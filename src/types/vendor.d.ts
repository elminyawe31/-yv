/* Installer packages ship platform binaries without bundled types. */

declare module '@ffmpeg-installer/ffmpeg' {
  const ffmpeg: { path: string; version: string; url: string }
  export default ffmpeg
}

declare module '@ffprobe-installer/ffprobe' {
  const ffprobe: { path: string; version: string; url: string }
  export default ffprobe
}
