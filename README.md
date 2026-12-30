# Win DJ

A two-deck mixing app for Windows. Add your songs, and it works out the BPM, beats and key, then beat-matches and mixes them. It can also split songs into vocals, drums, bass and melody.

![Win DJ with two songs loaded](docs/screenshot.png)

**What it does**

- Plays MP3, WAV, FLAC, AAC/M4A, OGG, Opus and AIFF files from your computer
- Matches tempo and beat between two decks, with seven transition styles and an Auto-mix that runs by itself
- Isolates vocals, beat or drums on either deck
- Loops, saved points, echo out, scratching, EQ, filter and key lock
- Records your mix to a WAV file
- Works offline after one download for stems

Spotify isn't supported, because its developer terms don't allow mixing its songs.

## Install

1. Download **Win-DJ-Setup-0.2.0.exe** from the [latest release](../../releases/latest).
2. Run it. It installs for your Windows user only and doesn't need administrator rights.
3. Open **Win DJ** from the desktop or Start menu.

The installer isn't signed, so Windows may show a blue SmartScreen box. Choose **More info**, then **Run anyway**.

You need 64-bit Windows 10 or 11 and about 1 GB of free space, plus room for stems. To update, close Win DJ and run the newer installer. To remove it, use **Installed apps** in Windows Settings; it asks before deleting your library.

## Mix two songs

1. Drop songs or a folder anywhere on the window.
2. Press **L** or **R** on a song to load it on the left or right deck.
3. Press **Play** on one deck.
4. Press **Mix now**. The other deck comes in on the next bar, matched beat for beat.

**Auto-mix** keeps going on its own. It plays Up next first, then picks the closest tempo and key from your library.

## Transition styles

| Style | What it does |
|---|---|
| Pick for me | Chooses from the tempos, and from stems if both songs have them |
| Bass swap blend | New song comes in without bass, bass swaps halfway, old song leaves |
| Crossfade | Even fade from one to the other |
| Fade out, fade in | Old song fades away, then the new one rises |
| Filter sweep | Old song thins out while the new one opens up |
| Echo out | Old song echoes away and the new one drops. Works at any tempo gap |
| Swap by stems | Drums change hands first, then bass, then vocals and melody |
| Cut on the beat | Straight switch on a bar line |

Songs more than 12% apart in tempo are not beat-matched, because the stretch would be obvious.

## The rest of the controls

- **Cue** sets a start spot while the deck is paused, and returns to it while it plays. **Sync** matches the other deck's tempo and beat.
- **Drag the platter or the waveform** to scratch. Click the small overview to jump.
- **Gain, High, Mid, Low and Filter** are knobs: drag up or down, and double-click to reset.
- **Tempo** is the slider beside each deck. Key lock keeps the pitch while the tempo changes.
- **Record** saves the mix. Press it again to stop.
- The same song can be on both decks.

## Loops

Pick 1, 2, 4 or 8 bars, then press **Loop**. It repeats from the start of the bar that is playing. Change the length while it runs, and press Loop again to carry on. Mix now ends the loop. A mix planned by Auto-mix waits until you do.

## Stems

**Stems** switches vocals, drums, bass and melody on or off. **Isolate** gives just the vocals, the beat (everything except vocals), or just the drums.

The first use downloads the separation model (166 MB). After that, songs are split on this computer in the background as you add them, one at a time, and the result is kept. A song you load goes to the front of the line. This uses about four processor cores: expect roughly a third of the song's length on a fast PC. The Stems column shows how far along each song is.

Saved stems take about 32 MB for each minute of music. The app asks before splitting a very large batch, and pauses if the drive has less than 5 GB free. To split songs only when you load them, turn off automatic splitting in **Settings**.

## If the beats look wrong

Use **Fix beats** under the deck. ÷2 and ×2 correct a BPM read at half or double speed. Tap sets it by hand. ‹ and › move the grid, and Bar starts here sets beat one.

## Echo out

Press **Echo out** under a turntable while its song plays. The last beat repeats and fades over about ten beats while the song itself goes silent, then the deck stops. Press it again before then to bring the song back, still in time. With Auto-mix on, the next song starts straight away.

## Points

Points 1 to 4 save a spot on the nearest beat. Press one again to jump back, or right-click to clear it. Playback starts exactly on the point. If the deck is synced and you press off the beat, it keeps the tempo but not the beat; press Sync twice to line it up again. To stay on the beat instead, turn on **Start just before a point when the song is already playing** in Settings.

## Keyboard shortcuts

Click a deck to select it. The selected deck has a coloured outline, and these keys control it:

| Key | Action |
|---|---|
| Space | Play or pause |
| [ | Go to the start of the song |
| ] | Set the cue, or go back to it |
| Left / Right arrow | Back or forward 16 beats |
| S, K, L | Sync, key lock, loop |
| F | Echo out |
| - and = | Shorter or longer loop |
| V, B, D | Isolate vocals, beat or drums |
| 1 to 4 | Save or jump to a point |

X selects the other deck, M mixes, and A turns Auto-mix on or off. Q, W, E, R always control the left deck, and P, O, I, U the right. Change any of these in **Settings**.

## Where things are kept

Your songs stay where they are. Recordings go to Music\Win DJ. The library, analysis and stems are in %APPDATA%\Win DJ. Versions up to 0.1.4 were called Mixing App; their library, points and stems move over the first time Win DJ opens.

## Run or build it yourself

You need Node.js 22 or newer.

```
cd app
npm ci
npm start            # run the app
npm test             # run the tests
npm run installer    # build the Windows installer into dist/
```

The installer build also needs [NSIS](https://nsis.sourceforge.io) (`makensis` on the PATH, or `apt install nsis`). It works on Windows and Linux. It downloads the pinned runtimes in `installer/runtime.json` and checks each one's hash.

| Folder | What is in it |
|---|---|
| `app` | The app. `renderer/engine.js` is the mixing engine, `renderer/analysis.js` finds the beats, `stems-worker.js` splits songs |
| `app/tests` | Automatic tests, and `check-app.mjs`, which drives the installed app |
| `installer` | The installer script and build |

## Credits

Built with Electron, Node.js, ONNX Runtime, music-metadata and Meta's HT-Demucs separation model, all MIT licensed. Their licences are in `installer/licenses` and installed with the app.
