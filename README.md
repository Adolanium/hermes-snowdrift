<div align="center">

  <a href="https://github.com/NousResearch/hermes-agent">
    <img src="https://github.com/user-attachments/assets/ac2f5702-c842-4b2e-9340-737481fa0ece" width="96" height="96" alt="Nous Research Hermes mark" />
  </a>

  # Snowdrift

  **It snows in your Hermes desktop, and the snow settles on the message box.**

  One theme for Hermes Desktop, with a winter scene behind the whole window.
  By night, snow falls past a moon, stars, three snowy ridges and a few pines.
  By day, the same hills sit under an overcast morning sky.
  Flakes that reach the message box stay there and build into a drift, and you can brush it off with the pointer.

  <sub>FOR <a href="https://github.com/NousResearch/hermes-agent">HERMES DESKTOP</a> &nbsp;·&nbsp; COMMUNITY THEME &nbsp;·&nbsp; VERSION 0.1.7</sub>

  <br /><br />

  [Try it in a minute](#try-it-in-a-minute) &nbsp;·&nbsp; [Night and day](#night-and-day) &nbsp;·&nbsp; [The drift](#the-drift) &nbsp;·&nbsp; [Switch any time](#switch-any-time)

</div>

![The Hermes Desktop window split diagonally: on the left, a pale winter morning with white hills and slate pines; on the right, a dark night with a moon and falling snow; a drift of snow lies along the top of the message box across both halves](media/banner.png?v=0.1.0)

## Try it in a minute

You need Hermes Desktop 0.22.2 or later, with the redesigned interface (the default). You don't need a terminal.

**1. Install.** In Hermes Desktop, open **Hermes Market → Plugins** and click **Install from Git**. Paste this address, click **Review repository**, then install:

```text
https://github.com/Adolanium/hermes-snowdrift
```

<details>
<summary>Prefer the terminal?</summary>

<br />

```sh
hermes plugins install Adolanium/hermes-snowdrift
```

If it asks whether to enable the plugin, either answer works. That switch is for the agent side, and Snowdrift has nothing there.

</details>

**2. Turn it on.** **Snowdrift** now appears in the same Plugins list. Flip its switch on. Desktop plugins installed from a package start turned off, and this is the step people miss.

**3. Pick the theme.** Type this in the message box and press Enter:

```text
/skin snowdrift
```

The whole app changes on the spot, with no restart.

## Night and day

Snowdrift follows your Hermes light/dark setting. Click a picture to see the full window.

| [![Night: snow falling past a moon over dark blue ridges and pines, with a drift on the message box](media/shots/night.png?v=0.1.0)](media/shots/night.png?v=0.1.0) | [![Day: pale blue-grey sky over white hills and slate pines, with white flakes and a drift on the message box](media/shots/day.png?v=0.1.0)](media/shots/day.png?v=0.1.0) |
|:---:|:---:|
| **Night** (dark mode) | **Day** (light mode) |

- **Night.** Near-black blue with a moon, a few stars, three ridges and pines. The snow falls behind the app, so it never crosses your text.
- **Day.** An overcast winter morning over the same hills. The snow stays white, and the drift gets a thin outline so it stands off the pale sky.

## The drift

![The message box with a drift along its top edge, a gap brushed out of the middle, and loose snow falling in front of the box](media/shots/brush.png?v=0.1.0)

- **It builds.** Flakes that reach the top of the message box stay there. The drift grows over a couple of minutes, lumpy and soft, and stops when it is full.
- **You can brush it off.** Move the pointer through the drift and the snow comes away. A quick swipe knocks it off the box, and a slow pass pushes it along into a heap.
- **Make a snowball.** Press into the drift and hold, drag, and let go to throw it. It bursts where it lands on the box, and the snow stays there. Over text and buttons the press is the app's, as always.
- **Click it** and a chunk drops. Sending a message shakes a little loose.
- **Loose snow falls in front of the box**, and powder hangs in the air for a moment.

Only the drift answers the pointer. The falling snow ignores it.

## Switch any time

Snowdrift is a normal Hermes theme, so all the usual ways to switch work:

| Where | What to do |
| --- | --- |
| **Message box** | `/skin snowdrift`. `/skin list` shows every theme; `/skin` alone moves to the next one. |
| **Command palette** | Press <kbd>Ctrl</kbd> <kbd>K</kbd> (<kbd>⌘</kbd> <kbd>K</kbd> on macOS), choose **Change theme**, and pick **Snowdrift**. |
| **Settings** | **Settings → Appearance → Advanced**, under **Theme**. |

To go back to the stock look, type `/skin nous`.

## Small decisions, already made

- **The chat stays readable.** The scene is at full strength only on an empty chat. With a conversation or another page open, it fades to under a third and the snowfall thins.
- **Easy on the machine.** The snow is drawn on the graphics card by a background worker at 24 frames a second, with each flake blurred along its path so it reads as smooth. It takes no time from the app's own thread.
- **It snows while you are there.** After 40 seconds without the pointer, a key or the wheel (4 seconds once Hermes is not the front app) the snowfall dies away, and the theme draws nothing until you come back. The drift and the scene stay. It also stops while the window is hidden.
- **Snow off, scene on.** Press <kbd>Ctrl</kbd> <kbd>K</kbd> (<kbd>⌘</kbd> <kbd>K</kbd> on macOS) and run **Snowdrift: Toggle snowfall**. Nothing falls and nothing settles, and the night, the moon and the hills stay. Run it again to bring the snow back. Your choice is remembered.
- **Calm when you ask for it.** With your system's reduced-motion setting on, the scene and the drift are one still picture, and the pointer does nothing to it.
- **Menus and dialogs come first.** The drift is hidden while a page such as Settings covers the chat, and menus and dialogs open over it.
- **Works without a graphics card.** If WebGL is not available, you get the plain palette and the drift, with no falling snow.
- **Hermes's own lettering.** Snowdrift keeps the app's fonts.
- **Nothing leaves your machine.** The plugin is one file with no images, no fonts and no network requests.
- **Yours to tune.** The numbers at the top of [`desktop/plugin.js`](desktop/plugin.js) (`SNOW`) set how much snow falls, how deep the drift gets, the frame rate, and how long the snow keeps falling when you are away (`lull: 0` never stops it).

## If the scene does not show

If you get the drift on the message box but plain stock colours and no night scene behind it, Hermes is painting a terminal skin called `snowdrift` in place of this theme. That happens when `display.skin` in `~/.hermes/config.yaml` is set to `snowdrift`, or a `snowdrift.yaml` sits in `~/.hermes/skins/`: Hermes looks a name up among terminal skins before plugin themes. Set `display.skin` back to `default`, restart Hermes Desktop, and pick **Snowdrift** from the theme picker. From 0.1.3 the theme tells you when this is the case.

If the colours are Snowdrift's (pale blue by day, navy at night) and snow falls but the hills and the moon are missing, switch to another theme and back, or quit Hermes Desktop fully and open it again. The theme keeps sending the scene until the sky shows it. From 0.1.6 it also checks the sky's canvas itself, starts the sky afresh when the scene is not on it, and as a last resort draws the sky without a worker.

If it still stays plain, open the command palette (Ctrl K) and run **Snowdrift: Copy sky report**. It copies a short record of what the sky did since the app started (sizes, timings, which step failed, and your browser engine's version string; no chat content) to the clipboard, which is worth pasting into an issue. Nothing is sent anywhere.

## Update or remove

```sh
hermes plugins update hermes-snowdrift
hermes plugins remove hermes-snowdrift
```

Or use **Hermes Market → Plugins**: switch **Snowdrift** off to hide the theme, or remove it from there. If Snowdrift was active, Hermes goes back to its default theme.

## What it touches

- **Theme registration** through the Desktop plugin SDK, the same way any theme plugin adds itself to the picker.
- **Style rules** that apply only while Snowdrift is active, and disappear when you switch away. They make the window's main backgrounds translucent so the scene shows through, mostly through the redesigned interface's own colour tokens.
- **Two canvases.** One behind the app for the scene and the falling snow, drawn with WebGL in a worker. One in front of the message box for the drift and the snow knocked off it, only as large as that area (the whole window while a snowball is about) and never taking clicks. Both are removed when you switch themes or turn the plugin off.
- **A few listeners.** It watches Desktop's active theme and mode, window resizes, and the message box's position and size. It listens for pointer movement, clicks, key presses and the wheel to move the drift and to know someone is there. The only press it keeps for itself is one on bare snow that picks up a snowball. It reads the pointer's position and whether Enter was pressed, and stores nothing.

It makes no network requests, adds no agent tools, hooks or background processes, and reads none of your data. The one thing it saves is whether you turned the snow off.

The drift finds the message box by Hermes Desktop's own markup, because the plugin SDK has no slots for decoration yet. If a Desktop update renames that markup, the drift does not appear and the scene falls back to the plain palette. Nothing else breaks.

## Compatibility

| Hermes Desktop | Platform | Status |
| --- | --- | --- |
| Redesigned interface | macOS | Tested, dark and light |
| Redesigned interface | Windows, Linux | Expected to work; not yet tested |
| Classic interface | any | Not yet tested |

## More themes

Snowdrift installs side by side with these packs, and none of their theme names overlap, so every theme shows up in the same picker.

- **[Borealis](https://github.com/Adolanium/hermes-borealis)**: a live dithered aurora over mountains and a lake.
- **[Pantheon](https://github.com/Adolanium/hermes-pantheon)**: 18 Greek gods in dithered marble.
- **[Kemet](https://github.com/Adolanium/hermes-kemet)**: 12 Egyptian gods in painted relief and gold leaf.
- **[Asgard](https://github.com/Adolanium/hermes-asgard)**: Norse gods carved in runestone and wood.
- **[Nous](https://github.com/Adolanium/hermes-nous)**: Nous Research characters as video game heroes.

<br />

<div align="center">
  <strong>Snowdrift</strong><br />
  <sub>Let it settle. Start typing.</sub>
</div>

<br />

## License

[MIT](LICENSE).

> **Community project**
>
> Snowdrift is an independent community theme. It is not affiliated with, endorsed by, sponsored by, or officially associated with [Nous Research](https://github.com/NousResearch) or the [Hermes Agent project](https://github.com/NousResearch/hermes-agent). Hermes, Hermes Agent, and Nous Research are names and marks belonging to their respective owners.
