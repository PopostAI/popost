# README video previews

The public sample uses the same editor shell, timeline compiler, and edit operations as `popost video preview --edit`. The browser loads a published project snapshot into a tab-local draft. Cloud sync, project uploads, and server-side exports are unavailable in this host.

The build keeps the original timeline and makes lightweight playback versions of the media. Build the static files with Node and FFmpeg after running `npm ci`.

```sh
node scripts/showcase-video/build.mjs cases.json path/to/new-output-directory
```

The input is a JSON array. Each entry has an `id` such as `case-18`, the path to its approved project directory in `project`, the path to its published MP4 in `video`, and `titles` with `en` and `zh` labels. List additional dependencies referenced within the scene HTML and scripts in `sceneAssets`, using project-relative paths. Include applicable licenses with third-party scene scripts.

Serve the output over HTTPS or localhost. Open `case-18/en.html` or `case-18/zh.html` to test both languages. Before deployment, verify playback and an edit in each case, and open a fresh tab to check that it starts from the published snapshot. Publish the generated folder under a new versioned prefix on the public media host, then update the two README files.
