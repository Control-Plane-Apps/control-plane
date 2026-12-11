/**
 * LegendList hides its rows (opacity 0) until its first scroll to the end
 * settles, but always draws ListHeaderComponent. The iPhone Assistant puts
 * its overview (brief, Today with the Tasks link, Decide) in that header, so
 * on launch the overview showed alone at the top of the list, then the
 * conversation appeared and the header scrolled away. The header keeps its
 * layout (the list needs its size) but stays invisible until the rows show.
 */
export const THREAD_FEED_HEADER_REVEAL_CAP_MS = 1500;

export function threadFeedHeaderVisible(input: {
  /** The list instance currently mounted (its React key). */
  readonly listMountKey: string;
  /** Key of the instance that reported onLoad (rows revealed). */
  readonly loadedListKey: string | null;
  /** Key of the instance whose reveal cap expired. */
  readonly expiredListKey: string | null;
  readonly feedLength: number;
}): boolean {
  // Nothing to scroll to: the header is the whole screen, nothing can jump.
  if (input.feedLength === 0) return true;
  return input.loadedListKey === input.listMountKey || input.expiredListKey === input.listMountKey;
}
