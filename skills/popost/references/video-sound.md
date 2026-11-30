# Video sound: voice, music, clip sound and effects

Read this before you plan the sound of a video: the voice-over, the music, what each generated clip sounds like, and
the effects. The programs hold a project to these rules (`popost video check`, `materials`, `render`); this page says
why and what to do.

## The five rules

- **R1. One lead voice at any moment.** A clip in which the video's speaker talks plays at full level, and no
  voice-over lies over it. While the voice-over speaks, the sound of the clips under it is lowered by 18 dB, with
  ramps of 0.2 s, and comes back in its pauses.
- **R2. One music source at any moment.** By default the video has one music bed for its whole length: the user's
  own file first; else the reference's own music, its soundtrack kept as it is, when the reference has music and
  nobody speaks over it (no narration, no on-camera lines; sung words belong to the song); else one generated track
  when the reference has music; none when the reference has none. Clips are asked for speech, ambience and effects
  only, never music.
- **R3. Every clip has a sound mode**: `speech`, `exhibit`, `ambience` or `silent` (below). It decides the end of the
  clip's prompt, whether it is made with a sound track, and how it is mixed.
- **R4. Music made by a clip is an exception** with a recorded basis, shown to the user with the plan: (a) one
  continuous clip with no cut; (b) the reference changes its music per segment on purpose (then no bed there); (c)
  music in the scene; (d) singing or lip-sync; (e) a short brand sting; (f) the user's own filmed footage; (g) the
  user's explicit wish.
- **R5. Music and voice follow the reading of the reference, not taste.** A voice-over only when the reference has
  narration or the user asked for one; music only when the reference has music or the user asked for it; none where
  the reference has music only when the user said so.

Kept on purpose: the timed lines in the prompt of a clip that re-makes a speaking shot (`video-performers.md`), and
the check that a clip really said its lines (below).

## Sound modes of a clip

A material request names its clip's sound mode in `"sound"`; a use of the clip on the timeline may name another in
`"soundMode"` (on a segment base or a video item).

| Mode | What the clip is | Prompt | Mix |
|---|---|---|---|
| `speech` | its person is the video's speaker | the voice leads, clear and close, over the quiet sound of the place; no music | full level; no voice-over over it (R1) |
| `exhibit` | the thing shown (a song, a demo, a performance): all its sound belongs to it | left free | lowered 18 dB under the voice-over, full level in its pauses; the bed gives way |
| `ambience` | a place or an action: its sound, nobody speaks | only the sound of the place and of what happens; no voice, no music | lowered 18 dB under every voice |
| `silent` | B-roll under a narrator, never heard | nobody speaks to the camera | not heard |

Left out, the mode is inferred: a request with `"speech"` lines is `speech`; in a re-make of a reference whose
speech is narration and whose places are not heard (`materials --template`, from the reading), a clip without lines
is `silent`; any other clip is `ambience`. `"sound": "speech"` without lines, and `"silent"` or `"ambience"` with
lines, are refused before anything is paid.

A `silent` clip is asked for without a sound track (`generateAudio: false`) only on a model whose
`audioOptional` is true (`popost video generate --models`); any other model makes its track as usual and
`materials` takes it out of the file. The mode is kept beside the clip, `<clip>.mode.json`, and the mix reads it; a
clip made before it was named keeps its file and gets the receipt. A clip made without sound has no audio stream at
all: everything that reads a clip's sound (the mix, the render, the Studio, the draft export, the checks) takes it as
silence. A speaking clip that comes back that way says nothing: materials and `speech-check` report it, with a
remake to offer.

## The music plan

Agree the music with the user in the cost overview of `video.md` (the end of step 1), where they agree the budget,
before any clip is made: say which music the video will have and that a file of their own replaces it. Then record it:

```bash
popost video music plan --project project --reading ref                 # prints what the reading proposes, free
popost video music plan --project project --music generated --style "<genre, mood, tempo, instruments>"
popost video music plan --project project --music own                   # the user's file (popost video music own)
popost video music plan --project project --music reference             # the reference's own music, kept as it is
popost video music plan --project project --music none
```

- `--reading` is what describe wrote (its `sound.json`) or the template; without it the plan reads the template the
  project was filled from. Without `--music` the command prints the plan on record, or the proposal: `own` when a
  file of the user's is in `assets/`; `reference` when the reference has music and nobody speaks over it (free);
  `generated` when the reference has music under spoken words (with the quote's credits; ask the user for a file of
  their own first); `none` when it has none; `ask` when the reading cannot tell (ask the user, or run describe with
  the sound analysis).
- `reference` keeps the reference's soundtrack whole: its music, effects and ambience, at the reference's timing (its
  breaks are its own). It is never possible where the reference has narration or on-camera lines: its old words must
  not come into the new video, so the plan refuses it; plan the user's file or a generated bed there. After the first
  fill, `popost video replication sound <project> --reference <the reference video> --out <project>/assets/reference.wav
  --given "<the user's words that agreed>"` takes it out and verifies it; write `"sound": "assets/reference.wav"`
  into the fill and fill again (`video-replication.md`). It is the original's music: say so once with the plan (the
  `show` line), so the user posts where that music may be used or gives a file of their own.
- A plan that departs from the reading (generated music where the reference has none, none where it has some) needs
  the user's own words: `--asked "<their words>"`. `own` is always allowed; `reference` only where there is music
  to keep and no spoken words.
- Generated music needs a connected account. When popost.ai's music generator is not available (its quote answers
  HTTP 503, nothing is charged), the plan has no generated bed and says so in one line (`unavailable`); the user's
  own file still works. Say it once to the user; nothing waits for the generator or asks it again.
- `music plan` prints `show`: the lines to put in front of the user with the other items and the price.

### Music breaks: where the reference's music stops

A reference's music often stops for a moment on purpose: a drop before the last hook, a tape stop between sections.
`describe` finds these breaks in what it measured (`sound.json`, `facts.musicBreaks`: `from`, `to` in seconds,
`kind`, `depthDb`), only when the sound analysis heard music:

- a **silence**: the sound stops altogether for 0.3 s or more (`measured.silences`);
- a **dip**: one to three half-second level steps (0.5 to 1.5 s) that each lie 12 dB or more under the median level
  of the 3 s before and after them.

Not a break: the first and last 0.5 s (intro, outro), anything outside the music sections the analysis heard, a quiet
stretch longer than 1.5 s, and a kind of break that comes more often than once every 3 s (the gaps between the notes
of a sparse music, the pauses of a voice over a quiet bed). In a reference with speech (the sound analysis heard
some, or `speech-kind confirm` gave any kind other than none) only silences count: a pause of the voice over a quiet
bed is a dip too, so dips are left out (`facts.dipsUnderSpeech` counts them) and the plan says so. REFERENCE.md and
the default plan list them.

By default the bed follows them. `music plan --music generated|own` records the reading's breaks with the plan
(`breaks`) and `show` lists them; `template fill` then writes them on the music track as `"gaps"`, seconds of the
video, on which the mix makes the bed silent, with a fade of about 80 ms before each gap and 40 ms after it, so it
sounds like a deliberate stop and not a click. When `template fill` re-times the video to its spoken lines, each gap
keeps its length and ends where the reference's music comes back, moved with the shots; otherwise it keeps the
reference's times. In a `video.json` written another way, add them to the music track yourself:
`{ "id": "music", "type": "audio", "material": "music", "role": "music", "gaps": [[39.32, 40.02]] }`.

```bash
popost video music plan --project project --breaks none      # the bed plays straight through the reference's breaks
popost video music plan --project project --breaks follow    # back to the default: the bed stops where the reference's music does
```

`--breaks` goes with `--music` or alone on the plan on record; `template fill` again writes or drops the gaps. While
the plan follows breaks and the music track has fewer `"gaps"` than there are breaks, `check` and `preview` warn.

### Exceptions: music made by a clip (R4)

```bash
popost video music plan --project project --clip-music assets/band.mp4 --basis c --why "<what the reading says, or the user's words>"
popost video music plan --project project --clip-music all --basis a --why "the reference is one continuous take"
popost video music plan --project project --drop-clip-music assets/band.mp4
```

`--basis` takes the letter (a to g) or its name: `single-clip`, `per-segment`, `in-scene`, `sung`, `brand-sting`,
`own-footage`, `user-wish`. `--clip-music all` records an exception for the whole video; (a) is always for the
whole video. The record goes into `music-plan.json` with its words, `show` lists it, and `materials` lists the
exceptions its clips use in its price (`confirm.clipMusic`). A clip under a recorded exception is asked for without
the sentence about music; a request may also name it, `"clipMusic": "in-scene"`, which is refused while no such
exception is on record.

In the mix the bed gives way altogether (60 dB, ramps of 0.5 s) while a clip with music of its own is heard (an
`exhibit`, or a clip made under an exception), and comes back after it. With (a), or (b) for the whole video, the
video has no bed: a music track is refused. `check` also refuses two music tracks at once, a bed whose `"gain"`
keeps it up under such a clip, two clips with music heard together, and a transition over words a person says on
camera (cut speaking clips hard).

## Generated music

With a connected account, `popost video music quote` prices a track and `popost video music make` makes it, paid
in credits as every other paid command (`--confirm --max-credits <left>`). The quote names the tier that will make
it (`model`) and the longest track it makes (`maxTrackSeconds`); a video longer than the longest track popost.ai
makes is refused with that maximum (`maxSeconds`): give the length of the part that has music, or leave the music to
the user. popost.ai returns a whole track and is asked for instrumental music and a length in words, so the track
can be longer or shorter than asked: `make` asks for 4 s more when they cost the same credits, cuts a longer track to
the video's length with a fade-out of 1 s and records both lengths in its receipt. Its `seconds` is the measured
length of the file; `short` says the file is still shorter than the video, whose end would then have no music.
Details of the commands: `video-tools.md`, "Generated music".

## One voice per character: the voice sample

Every speaking clip of a character gets one reference sound of that character's voice, and the voice-over of the
same character is spoken with the same registered voice, so the person sounds alike on camera and off. The sample
(`assets/voices/<id>.sample.wav`, 2 to 10 s) is cut from the registered voice by default; cut it from a recording
the user gave or from an approved clip in which the person speaks with:

```bash
popost video voice sample project --speaker host --from <recording or clip> [--start 3.2 --end 9.0]
```

Without `--start`/`--end` it takes the cleanest run of speech. A clip of several speakers gets each one's sample,
shorter so that they fit the model's reference sounds together; a model that takes fewer reference sounds than a
clip needs is refused before anything is uploaded or paid.

## Did the clip say its lines: the speech check

A model speaks the lines of its prompt, but not always all of them, and not exactly in their slots. After speaking
clips are made:

```bash
popost video speech-check project                                     # prices popost.ai's transcription: exit code 3
popost video speech-check project --confirm --max-credits <left>
```

Each clip with a script is transcribed once (the user's own transcriber, or popost.ai's, priced first), and its
words are held against the script: a clip that says less than 80% of its words is an error (`speech-not-as-written`)
that names what is missing. Explain the required repair and apply the shared [authorization policy](onboarding.md):
continue with the exact `materials --approve-unplanned <key>` only when that repair and price are already covered;
otherwise obtain authorization first. Keep the failed result and receipt. The measured word times go into the clip's receipt: the mix lowers other
sound on what was really said, and `template fill` puts the caption of each spoken line on the time it was said.

## Sound effects: the `sfx` item

An effect is an audio track of role `sfx`, placed by the frame its file starts on:

```json
{ "id": "sfx-1", "type": "audio", "material": "audio-whoosh", "role": "sfx", "at": 48, "gain": -6, "cue": "title slam" }
```

- `material`: an audio material (`{ "id": "audio-whoosh", "kind": "audio", "file": "assets/sfx/whoosh.wav" }`).
- `at`: the frame of the video the effect starts on (an integer, inside the video). It plays to the end of its file;
  `during` instead of `at` places it on a span as any audio track, and with both, `at` is its start and the span its end.
- `gain`: its level in the mix, in dB (default 0). It sits above the music and below speech: while the voice-over or
  a person of a clip speaks it comes down 6 dB, ramps of 0.2 s.
- `lead: true`: the effect is the lead of its moment and keeps its level under speech.
- `cue`: the event it was placed for, for the record; `fadeOut` as on any audio track.
- In a project made from a reference, an effect's file has a record of where it came from like any other sound
  (`<file>.sfx.json`, written by the command that brought the effect in).
- The effects catalogue lists free effects (CC0) by name and use, served from popost.ai's public storage:
  `popost video sfx list`, `sfx get`, `sfx place` (effects placed by rule on the scenes' cues, transitions and
  caption reveals, following the reading) and `sfx extract` (effect sounds taken from the reference, for the user's own
  re-make only). Read [video-sfx.md](video-sfx.md) before placing effects.
