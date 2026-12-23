/** Limit the longest edge to side without enlarging smaller images. Shared by preview captures, attachments and picks. */
export function fitImage(image: Electron.NativeImage, side: number): Electron.NativeImage {
  const size = image.getSize();
  const long = Math.max(size.width, size.height);
  if (long <= side) return image;
  const scale = side / long;
  return image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)), quality: 'best' });
}
