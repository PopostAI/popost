# Sound effects: the catalogue, and effects in a project

The Skill has a catalogue of free sound effects (CC0, no attribution needed): whooshes, pops, clicks, typing, impacts,
risers, dings, shimmers, glitches, shutters, paper, ticks and stings, served from popost.ai's public storage. A project
names an effect by its id; the file is fetched once into a cache every project shares, and from there into the project
with the record of where it came from. Whether a video has effects at all follows the reading of the reference
(`video-sound.md`, R5): where the reading says the reference has none, place none unless the user asks.

```bash
popost video sfx list --cue pop                 # the sounds that serve a cue name (a scene's cues: popost video scene cues <project>)
popost video sfx list --category whoosh --full  # every field: address, sha256, peak, loudness, gain under a voice, lengths it fits
popost video sfx get pop-medium-in project      # into project/assets/sfx/, with its record and a material in video.json
popost video check project                      # holds every effect to the speech (below)
```

## Naming an effect

`sfx get` adds the material for you. Written by hand, a material names the sound by `effect`; its file is
`assets/sfx/<id>.<wav|m4a>` unless you give `file`:

```json
{ "id": "sfx-pop-medium-in", "kind": "audio", "effect": "pop-medium-in" }
{ "id": "sfx-1", "type": "audio", "material": "sfx-pop-medium-in", "role": "sfx", "at": 47, "cue": "pop" }
```

- `check` says when an effect is not in the project yet; `render`, the preview and the editor's draft export fetch it.
  Offline, a sound fetched before (by any project) is used from the cache; one never fetched stops the render with what
  to do. A download that is not the catalogue's file (its sha256 differs) is refused and nothing is kept.
- The cache is `~/.cache/popost/sfx` (`POPOST_SFX_DIR` moves it).
- In a project made from a reference, an effect plays only a file with its record (`<file>.sfx.json`, written by
  `sfx get` and by the fetch at render). A sound cut out of the reference or mixed by hand is refused.

## Choosing and placing

- Take the sound by the cue the scene declares (`popost video scene cues <project>` lists them with their frames):
  `sfx list --cue <name>`. Prefer the sound whose `fitsSeconds` holds the length of the move it marks; a soft
  `tier` for small moves, the larger ones for the moment that carries the shot.
- `at` is the frame the file starts on. A sound meets its event `sync` seconds after its start (a whoosh at its
  middle, a pop at its hit): `at` = the event's frame minus `round(sync × fps)`. `sfx get` prints it as
  `syncFrames`.
- `gain` is its level in dB. Under a voice-over the mix lowers it 6 dB by itself; `underVoiceDb` of the sound is the
  gain it suits there. `lead: true` keeps its level over speech: only for an impact that is the moment itself.
- One sound for a row of small moves, not one each.

## What check holds effects to

- Over a spoken line an effect, after its 6 dB duck, is heard at least 10 dB under the voice-over: closer is a warning
  (it competes with the words), within 3 dB or above is an error (it covers them). The fix names the gain to write.
- Away from speech, an effect more than 3 dB above the voice-over's level is a warning: it jumps out of the video.
- A lead effect over a line whose level is not known (a person speaking in a clip) is a warning unless it is an impact.
- More than ten effects starting within ten seconds is a warning: keep the ones of the main moments.

Levels: a sound of the catalogue by its loudness there, any other by its loudest 0.4 s; the voice-over by its
integrated loudness. Listen to the render where the check warns: the numbers are a guide, the ear decides.
