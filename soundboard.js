// Soundboard: every button with a data-sound attribute plays media/<data-sound>.mp3.
// Only one sound plays at a time. Clicking the button that is playing stops it,
// clicking another one stops the current sound and starts the new one.
// aria-pressed on a button (initially "false" in the HTML) tells assistive technology
// and the CSS that its sound plays.

const sounds = new Map(); // data-sound -> HTMLAudioElement, created on first use
let current = null;       // { button, audio } of the sound that is playing

function getAudio(button) {
    const name = button.dataset.sound;
    let audio = sounds.get(name);
    if (!audio) {
        audio = new Audio(`media/${name}.mp3`);
        // Follow the element itself, so external pauses (lock screen, headset) show too.
        const show = () => button.setAttribute("aria-pressed",
            String(!audio.error && !audio.paused && !audio.ended));
        for (const type of ["play", "pause", "ended"]) audio.addEventListener(type, show);
        // A failed element stays failed (browsers keep paused=false), whether it fails
        // before or during playback: forget it, the next click starts with a fresh one.
        audio.addEventListener("error", () => {
            button.setAttribute("aria-pressed", "false");
            if (current && current.audio === audio) current = null;
            if (sounds.get(name) === audio) sounds.delete(name);
        });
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

    const audio = getAudio(button);
    const playing = { button, audio };
    current = playing;
    audio.onended = () => {
        if (current === playing) current = null;
    };
    audio.play().catch((err) => {
        if (current === playing) current = null;
        // AbortError only means that a new click stopped the sound early.
        if (err.name === "AbortError") return;
        // Loading or decoding failed (offline, missing file). Depending on the browser
        // this runs before or after the error event, so do the same cleanup here.
        if (sounds.get(button.dataset.sound) === audio) sounds.delete(button.dataset.sound);
        button.setAttribute("aria-pressed", "false");
        console.warn(`Cannot play ${audio.src}:`, err);
    });
}

document.querySelector(".grid-container").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-sound]");
    if (button) toggle(button);
});
