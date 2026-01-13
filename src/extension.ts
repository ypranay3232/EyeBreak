import * as vscode from 'vscode';

type BreakMode = 'eye' | 'stretch' | 'meditate';

let statusBarItem: vscode.StatusBarItem;
let timerInterval: NodeJS.Timeout | undefined;

let lastActivityTime = Date.now();
let focusEndTime: number | null = null;
let graceUsedMs = 0;

// Context-aware silence flags
let isDebuggerActive = false;
let isTaskRunning = false;
let currentBreakMode: BreakMode = 'eye';


// Adaptive timing constants
const IDLE_THRESHOLD_MS = 2 * 60 * 1000;
const GRACE_INCREMENT_MS = 5 * 60 * 1000;
const MAX_GRACE_MS = 10 * 60 * 1000;

// Storage
const STORAGE_KEYS = {
	focusMinutes: 'eyeBreak.focusMinutesToday',
	breaksCompleted: 'eyeBreak.breaksCompletedToday',
	breaksSkipped: 'eyeBreak.breaksSkippedToday',
	lastInsightDate: 'eyeBreak.lastInsightDate'
};

let contextState: vscode.Memento;

/* -------------------- SETTINGS -------------------- */

function isEnabled(): boolean {
	return vscode.workspace.getConfiguration('eyeBreak')
		.get<boolean>('enabled', true);
}

function getFocusDurationMs(): number {
	const minutes = vscode.workspace.getConfiguration('eyeBreak')
		.get<number>('focusMinutes', 25);
	return minutes * 60 * 1000;
}

function getExerciseSeconds(): number {
	return vscode.workspace.getConfiguration('eyeBreak')
		.get<number>('exerciseSeconds', 10);
}

function shouldSilenceBreaks(): boolean {
	return isDebuggerActive || isTaskRunning;
}

function getStretchSeconds(): number {
	return vscode.workspace.getConfiguration('eyeBreak')
		.get<number>('stretchSeconds', 60);
}

function getMeditateSeconds(): number {
	return vscode.workspace.getConfiguration('eyeBreak')
		.get<number>('meditateSeconds', 120);
}



/* -------------------- ACTIVATE -------------------- */

export function activate(context: vscode.ExtensionContext) {
	contextState = context.globalState;

	// ---- Context signals ----
	context.subscriptions.push(
		vscode.debug.onDidStartDebugSession(() => isDebuggerActive = true),
		vscode.debug.onDidTerminateDebugSession(() => isDebuggerActive = false),

		vscode.tasks.onDidStartTask(() => isTaskRunning = true),
		vscode.tasks.onDidEndTask(() => isTaskRunning = false),

	);

	// Developer activity tracking
	context.subscriptions.push(
		vscode.workspace.onDidChangeTextDocument(() => {
			lastActivityTime = Date.now();
		})
	);

	// Status bar
	statusBarItem = vscode.window.createStatusBarItem(
		vscode.StatusBarAlignment.Right,
		100
	);
	context.subscriptions.push(statusBarItem);

	// Commands
	context.subscriptions.push(
		vscode.commands.registerCommand(
			'eye-break.startExercises',
			startBreakSession
		)
	);

	// Daily insight (once/day)
	showDailyInsightIfNeeded();

	// Start
	if (isEnabled()) {
		startFocusTimer();
	} else {
		statusBarItem.text = '👀 Eye Break: Disabled';
		statusBarItem.show();
	}
}

/* -------------------- FOCUS TIMER -------------------- */

function startFocusTimer() {
	clearExistingTimer();

	const baseDuration = getFocusDurationMs();
	focusEndTime = Date.now() + baseDuration;
	graceUsedMs = 0;

	recordFocusMinutes(baseDuration);

	timerInterval = setInterval(() => {
		if (!focusEndTime) return;

		const now = Date.now();
		const remaining = focusEndTime - now;
		const idleTime = now - lastActivityTime;

		// Extend focus if actively typing near end
		// Extend focus ONLY for meaningful sessions (>= 10 min)
		if (
			baseDuration >= 10 * 60 * 1000 &&
			remaining <= 60_000 &&
			idleTime < IDLE_THRESHOLD_MS &&
			graceUsedMs < MAX_GRACE_MS
		) {
			focusEndTime += GRACE_INCREMENT_MS;
			graceUsedMs += GRACE_INCREMENT_MS;
		}


		if (remaining <= 0) {
			clearExistingTimer();
			focusEndTime = null;
			onFocusComplete();
			return;
		}

		updateStatus('Focus', remaining);
	}, 1000);

	updateStatus('Focus', baseDuration);
}

function recordFocusMinutes(durationMs: number) {
	const minutes = Math.floor(durationMs / 60000);
	const current = contextState.get<number>(STORAGE_KEYS.focusMinutes, 0);
	contextState.update(STORAGE_KEYS.focusMinutes, current + minutes);
}

function onFocusComplete() {

	// 🔕 Context-aware silence
	if (shouldSilenceBreaks()) {
		statusBarItem.text = '👀 Focus extended (active context)';
		startFocusTimer();
		return;
	}

	vscode.window.showInformationMessage(
		'Break time. Choose how you want to recover:',
		'👀 Eye Care',
		'🧍 Stretch',
		'🧘 Meditate',
		'😴 Skip'
	).then(selection => {

		if (selection === '👀 Eye Care') {
			currentBreakMode = 'eye';
			vscode.commands.executeCommand('eye-break.startExercises');
			return;
		}

		if (selection === '🧍 Stretch') {
			currentBreakMode = 'stretch';
			vscode.commands.executeCommand('eye-break.startExercises');
			return;
		}

		if (selection === '🧘 Meditate') {
			currentBreakMode = 'meditate';
			vscode.commands.executeCommand('eye-break.startExercises');
			return;
		}

		if (selection === '😴 Skip') {
			const skipped = contextState.get<number>(
				STORAGE_KEYS.breaksSkipped, 0
			);
			contextState.update(
				STORAGE_KEYS.breaksSkipped, skipped + 1
			);

			resetBreakCycle();   // ← FIX 3 (CENTRALIZED)
			startFocusTimer();
		}

	});
}


/* -------------------- BREAK SESSION -------------------- */


function startBreakSession() {
	clearExistingTimer();

	const panel = vscode.window.createWebviewPanel(
		'eyeBreak',
		'Eye Break Exercises',
		vscode.ViewColumn.One,
		{ enableScripts: true }
	);

	let duration = getExerciseSeconds();

	if (currentBreakMode === 'stretch') {
		duration = getStretchSeconds();
	}
	if (currentBreakMode === 'meditate') {
		duration = getMeditateSeconds();
	}

	panel.webview.html = getBreakHtml(duration, currentBreakMode);

	statusBarItem.text = '👀 Break: Exercises running';

	panel.webview.onDidReceiveMessage(msg => {
		if (msg.type === 'DONE') {
			const completed = contextState.get<number>(
				STORAGE_KEYS.breaksCompleted, 0
			);
			contextState.update(
				STORAGE_KEYS.breaksCompleted, completed + 1
			);

			panel.dispose();

			resetBreakCycle();   // ← FIX 3 (REQUIRED)
			startFocusTimer();
		}
	});

}

/* ======================================================
   DAILY MICRO-INSIGHT
====================================================== */

function showDailyInsightIfNeeded() {
	const today = new Date().toDateString();
	const lastShown = contextState.get<string>(
		STORAGE_KEYS.lastInsightDate, ''
	);

	if (lastShown === today) return;

	const focus = contextState.get<number>(STORAGE_KEYS.focusMinutes, 0);
	const completed = contextState.get<number>(STORAGE_KEYS.breaksCompleted, 0);
	const skipped = contextState.get<number>(STORAGE_KEYS.breaksSkipped, 0);
	const total = completed + skipped;

	if (total > 0) {
		let risk = 'low';
		if (skipped > completed) risk = 'high';
		else if (skipped > 0) risk = 'moderate';

		vscode.window.showInformationMessage(
			`Yesterday you focused ${focus} min. ` +
			`Breaks: ${completed}/${total}. ` +
			`Eye strain risk: ${risk}.`
		);
	}

	contextState.update(STORAGE_KEYS.focusMinutes, 0);
	contextState.update(STORAGE_KEYS.breaksCompleted, 0);
	contextState.update(STORAGE_KEYS.breaksSkipped, 0);
	contextState.update(STORAGE_KEYS.lastInsightDate, today);
}

/* ======================================================
   UTILS
====================================================== */
function resetBreakCycle() {
	currentBreakMode = 'eye';
	graceUsedMs = 0;
	focusEndTime = null;
}

function updateStatus(mode: 'Focus' | 'Break', remainingMs: number) {
	const totalSeconds = Math.floor(remainingMs / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	statusBarItem.text = `👀 ${mode}: ${pad(minutes)}:${pad(seconds)}`;
	statusBarItem.show();
}

function clearExistingTimer() {
	if (timerInterval) {
		clearInterval(timerInterval);
		timerInterval = undefined;
	}
}

function pad(n: number): string {
	return n.toString().padStart(2, '0');
}


/* -------------------- WEBVIEW HTML -------------------- */

function getBreakHtml(
	exerciseSeconds: number,
	mode: BreakMode
): string {
	let title = '👀 Eye Exercises';
	let description = 'Follow the animation. Stay relaxed.';

	if (mode === 'stretch') {
		title = '🧍 Stretch Break';
		description = 'Stand up and gently stretch your neck, shoulders, and arms.';
	}

	if (mode === 'meditate') {
		title = '🧘 Meditation Break';
		description = 'Sit still, close your eyes, and focus on slow breathing.';
	}
	const isEyeMode = mode === 'eye';
	return `
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Eye Break</title>
<style>
	body {
		margin: 0;
		font-family: system-ui, sans-serif;
		background: #1e1e1e;
		color: #ffffff;
		display: flex;
		align-items: center;
		justify-content: center;
		height: 100vh;
	}
	.container {
		text-align: center;
		max-width: 500px;
	}
	.eye {
		width: 80px;
		height: 80px;
		border-radius: 50%;
		border: 4px solid #fff;
		margin: 0 auto 2rem;
		position: relative;
	}
	.eye::after {
		content: '';
		width: 20px;
		height: 20px;
		background: #fff;
		border-radius: 50%;
		position: absolute;
		top: 30px;
		left: 30px;
		transform-origin: center;
	}

	.exercise { font-size: 1.8rem; }
	.instruction { font-size: 1.1rem; opacity: 0.85; margin-bottom: 1.5rem; }
	.timer { font-size: 3rem; font-weight: bold; }
	.progress { margin-top: 1rem; font-size: 0.9rem; opacity: 0.7; }

	.horizontal::after { animation: horizontal 2s infinite ease-in-out; }
	.vertical::after { animation: vertical 2s infinite ease-in-out; }
	.diagonal-left::after { animation: diagonalLeft 2s infinite ease-in-out; }
	.diagonal-right::after { animation: diagonalRight 2s infinite ease-in-out; }
	.circle-cw::after { animation: circleCW 2s infinite linear; }
	.circle-ccw::after { animation: circleCCW 2s infinite linear; }
	.figure-eight::after { animation: figureEight 3s infinite linear; }
	.zoom::after { animation: zoom 2s infinite ease-in-out; }
	.blink::after { animation: blink 0.3s infinite; }
	.rest::after { animation: none; }

	@keyframes horizontal { 0%,100% { transform: translateX(-15px); } 50% { transform: translateX(15px); } }
	@keyframes vertical { 0%,100% { transform: translateY(-15px); } 50% { transform: translateY(15px); } }
	@keyframes diagonalLeft { 0%,100% { transform: translate(-15px,-15px); } 50% { transform: translate(15px,15px); } }
	@keyframes diagonalRight { 0%,100% { transform: translate(15px,-15px); } 50% { transform: translate(-15px,15px); } }
	@keyframes circleCW { from { transform: rotate(0deg) translateX(15px); } to { transform: rotate(360deg) translateX(15px); } }
	@keyframes circleCCW { from { transform: rotate(360deg) translateX(15px); } to { transform: rotate(0deg) translateX(15px); } }
	@keyframes figureEight { 0% { transform: translate(-10px,0); } 25% { transform: translate(0,-10px); } 50% { transform: translate(10px,0); } 75% { transform: translate(0,10px); } 100% { transform: translate(-10px,0); } }
	@keyframes zoom { 0%,100% { transform: scale(0.7); } 50% { transform: scale(1.2); } }
	@keyframes blink { 0%,100% { height: 20px; } 50% { height: 2px; } }
</style>
</head>
<body>
<div class="container">
${isEyeMode ? `
	<div class="eye" id="eye"></div>
	<div class="exercise" id="exercise"></div>
	<div class="instruction" id="instruction"></div>
	<div class="timer" id="timer"></div>
	<div class="progress" id="progress"></div>
` : `
	<div class="timer" id="timer"></div>
`}

</div>


<script>
	const MODE = "${mode}";
	const vscode = acquireVsCodeApi();
	const EXERCISE_DURATION = ${exerciseSeconds};
	if (MODE === 'eye') {
	const exercises = [
		{ name: "Look Left & Right", instruction: "Move your eyes slowly left and right", animation: "horizontal" },
		{ name: "Look Up & Down", instruction: "Move your eyes slowly up and down", animation: "vertical" },
		{ name: "Diagonal Left", instruction: "Look top-left to bottom-right", animation: "diagonal-left" },
		{ name: "Diagonal Right", instruction: "Look top-right to bottom-left", animation: "diagonal-right" },
		{ name: "Circular Clockwise", instruction: "Rotate your eyes clockwise", animation: "circle-cw" },
		{ name: "Circular Anti-Clockwise", instruction: "Rotate your eyes anti-clockwise", animation: "circle-ccw" },
		{ name: "Figure Eight", instruction: "Trace a figure 8 with your eyes", animation: "figure-eight" },
		{ name: "Near & Far Focus", instruction: "Focus near, then far", animation: "zoom" },
		{ name: "Blink Fast", instruction: "Blink rapidly to lubricate eyes", animation: "blink" },
		{ name: "Palming", instruction: "Close eyes, relax, and breathe", animation: "rest" }
	];

	let current = 0;
	let timeLeft = EXERCISE_DURATION;

	const eyeEl = document.getElementById("eye");
	const exerciseEl = document.getElementById("exercise");
	const instructionEl = document.getElementById("instruction");
	const timerEl = document.getElementById("timer");
	const progressEl = document.getElementById("progress");

	function render() {
		const ex = exercises[current];
		exerciseEl.textContent = ex.name;
		instructionEl.textContent = ex.instruction;
		timerEl.textContent = timeLeft;
		progressEl.textContent = \`\${current + 1} / \${exercises.length}\`;
		eyeEl.className = "eye";
		eyeEl.classList.add(ex.animation);
	}

	render();

	const interval = setInterval(() => {
		timeLeft--;
		if (timeLeft <= 0) {
			current++;
			if (current >= exercises.length) {
				clearInterval(interval);
				vscode.postMessage({ type: 'DONE' });
				return;
			}
			timeLeft = EXERCISE_DURATION;
		}
		render();
	}, 1000);
}else {
		// Stretch / Meditate
		let timeLeft = EXERCISE_DURATION;
		const timerEl = document.getElementById("timer");
		timerEl.textContent = timeLeft;

		const interval = setInterval(() => {
			timeLeft--;
			timerEl.textContent = timeLeft;
			if (timeLeft <= 0) {
				clearInterval(interval);
				vscode.postMessage({ type: 'DONE' });
			}
		}, 1000);
	}
</script>
</body>
</html>
`;
}

/* -------------------- DEACTIVATE -------------------- */

export function deactivate() {
	clearExistingTimer();
	statusBarItem?.dispose();
}