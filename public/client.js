// client.js

const talkButton = document.getElementById('talkButton');
const statusElement = document.getElementById('status');

let isTalking = false;
let websocket;
let audioContext;
let microphone;
let workletNode;

let audioQueue = [];
let isPlaying = false;
let nextPlayTime = 0;
let currentAudioSource = null;
let bufferedDuration = 0;
const PREBUFFER_SECONDS = 0.2;

let analyserNode;
let interruptionTimer = null;
const INTERRUPTION_SENSITIVITY = 0.02;
const INTERRUPTION_DELAY = 200;

talkButton.addEventListener('click', () => {
    if (isTalking) {
        stopConversation();
    } else {
        startConversation();
    }
});

async function startConversation() {
    isTalking = true;
    talkButton.textContent = 'Stop';
    talkButton.classList.add('active');
    statusElement.textContent = 'Connecting...';

    audioQueue = [];
    isPlaying = false;
    nextPlayTime = 0;
    bufferedDuration = 0;

    websocket = new WebSocket('ws://localhost:3000');

    websocket.onopen = async () => {
        try {
            statusElement.textContent = 'Listening...';

            audioContext = new (window.AudioContext || window.webkitAudioContext)({
                sampleRate: 24000,
                latencyHint: 'interactive'
            });

            if (audioContext.state === 'suspended') await audioContext.resume();
            await audioContext.audioWorklet.addModule('audio-processor.js');

            microphone = await navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
            });

            const source = audioContext.createMediaStreamSource(microphone);
            workletNode = new AudioWorkletNode(audioContext, 'audio-processor');

            analyserNode = audioContext.createAnalyser();
            analyserNode.fftSize = 512;
            analyserNode.smoothingTimeConstant = 0.5;

            source.connect(workletNode);
            source.connect(analyserNode);

            workletNode.port.onmessage = (event) => {
                if (websocket && websocket.readyState === WebSocket.OPEN) {
                    websocket.send(event.data.buffer);
                }
            };

            detectInterruption();
        } catch (error) {
            console.error('Error initializing audio:', error);
            statusElement.textContent = 'Error: ' + error.message;
            stopConversation();
        }
    };

    websocket.onmessage = async (event) => {
        if (event.data instanceof Blob || event.data instanceof ArrayBuffer) {
            statusElement.textContent = 'AI is speaking...';
            const audioData = event.data instanceof Blob ? await event.data.arrayBuffer() : event.data;
            addToPlaybackQueue(new Int16Array(audioData));
        }
    };

    websocket.onclose = () => stopConversation();
    websocket.onerror = () => stopConversation();
}

function stopConversation() {
    isTalking = false;
    talkButton.textContent = 'Talk';
    talkButton.classList.remove('active');
    statusElement.textContent = 'Click the button to start';

    interruptAI();

    if (microphone) microphone.getTracks().forEach(track => track.stop());
    if (workletNode) workletNode.disconnect();
    if (analyserNode) analyserNode.disconnect();
    if (audioContext && audioContext.state !== 'closed') audioContext.close();
    if (websocket) websocket.close();

    microphone = workletNode = audioContext = websocket = analyserNode = null;
}

function interruptAI() {
    audioQueue = [];
    bufferedDuration = 0;

    if (currentAudioSource) {
        try { currentAudioSource.stop(0); } catch (e) { }
        currentAudioSource = null;
    }

    isPlaying = false;
    nextPlayTime = 0;

    if (websocket && websocket.readyState === WebSocket.OPEN) {
        websocket.send(JSON.stringify({ type: 'interrupt' }));
    }

    if (isTalking) statusElement.textContent = 'Listening...';
}

function detectInterruption() {
    if (!isTalking || !analyserNode) {
        return;
    }

    requestAnimationFrame(detectInterruption);

    if (!isPlaying) {
        return;
    }

    const dataArray = new Uint8Array(analyserNode.frequencyBinCount);
    analyserNode.getByteTimeDomainData(dataArray);

    let peak = 0;
    for (const v of dataArray) {
        const value = Math.abs(v / 128.0 - 1.0);
        if (value > peak) {
            peak = value;
        }
    }

    if (peak > INTERRUPTION_SENSITIVITY) {
        if (!interruptionTimer) {
            interruptionTimer = setTimeout(() => {
                interruptAI();
                interruptionTimer = null;
            }, INTERRUPTION_DELAY);
        }
    } else {
        if (interruptionTimer) {
            clearTimeout(interruptionTimer);
            interruptionTimer = null;
        }
    }
}

function addToPlaybackQueue(pcmData) {
    if (!audioContext) return;

    const float32Data = new Float32Array(pcmData.length);
    for (let i = 0; i < pcmData.length; i++) {
        float32Data[i] = pcmData[i] / 32768.0;
    }

    const audioBuffer = audioContext.createBuffer(1, float32Data.length, 24000);
    audioBuffer.copyToChannel(float32Data, 0);

    audioQueue.push(audioBuffer);
    bufferedDuration += audioBuffer.duration;

    if (!isPlaying) {
        schedulePlayback();
    }
}

function schedulePlayback() {
    if (!isPlaying && bufferedDuration < PREBUFFER_SECONDS && audioQueue.length > 0) {
        return;
    }

    if (audioQueue.length === 0) {
        isPlaying = false;
        bufferedDuration = 0;
        if (isTalking) statusElement.textContent = 'Listening...';
        return;
    }

    isPlaying = true;
    const bufferToPlay = audioQueue.shift();
    const source = audioContext.createBufferSource();
    source.buffer = bufferToPlay;
    source.connect(audioContext.destination);

    const playTime = Math.max(audioContext.currentTime, nextPlayTime);
    source.start(playTime);

    nextPlayTime = playTime + bufferToPlay.duration;
    currentAudioSource = source;

    source.onended = () => {
        if (currentAudioSource === source) currentAudioSource = null;
        schedulePlayback();
    };
}
