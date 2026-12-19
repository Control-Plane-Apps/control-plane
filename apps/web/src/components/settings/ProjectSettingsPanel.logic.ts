export function projectGroupTitleNeedsUpdate(
  memberTitles: ReadonlyArray<string>,
  nextTitle: string,
  wasEdited: boolean,
): boolean {
  return wasEdited && memberTitles.some((title) => title !== nextTitle);
}

/**
 * Shows a folder path the way the Project board does (`~/Code/hometrace`):
 * a macOS, Linux or Windows home directory prefix becomes `~`. The path lives
 * on the Project's machine, so this matches the usual home layouts rather
 * than this device's home.
 */
export function abbreviateHomePath(path: string): string {
  const posix = /^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/.exec(path);
  if (posix) return `~${path.slice(posix[0].length)}`;
  const windows = /^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/.exec(path);
  if (windows) return `~${path.slice(windows[0].length)}`;
  return path;
}
