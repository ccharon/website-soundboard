// Soundboard: every button with a data-sound attribute plays media/<data-sound>.mp3.
// Only one sound plays at a time. Clicking the button that is playing stops it,
// clicking another one stops the current sound and starts the new one.

const sounds = new Map(); // data-sound -> HTMLAudioElement, created on first use
let current = null;       // { button, audio } of the sound that is playing

function getAudio(name) {
    let audio = sounds.get(name);
    if (!audio) {
        audio = new Audio(`media/${name}.mp3`);
        sounds.set(name, audio);
    }
    return audio;
}

function stopCurrent() {
    if (!current) return;
    current.audio.pause();
    current.audio.currentTime = 0;
    current = null;
}

function toggle(button) {
    // A sound paused from outside (lock screen, headset, phone call) counts as
    // stopped, so the next click on its button plays it again.
    const wasPlaying = current && current.button === button && !current.audio.paused;
    stopCurrent();
    if (wasPlaying) return;

    const audio = getAudio(button.dataset.sound);
    const playing = { button, audio };
    current = playing;
    audio.onended = () => {
        if (current === playing) current = null;
    };
    audio.play().catch((err) => {
        if (current === playing) current = null;
        // AbortError only means that a new click stopped the sound early.
        if (err.name === "AbortError") return;
        // Loading or decoding failed (offline, missing file). A failed element stays
        // failed, so drop it and let the next click start with a fresh one.
        if (sounds.get(button.dataset.sound) === audio) sounds.delete(button.dataset.sound);
        console.warn(`Cannot play ${audio.src}:`, err);
    });
}

document.querySelector(".grid-container").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-sound]");
    if (button) toggle(button);
});
