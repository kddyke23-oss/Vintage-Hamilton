// Groups a flat, oldest-first list of comments into two-level threads.
//
// Every reply is stored with parent_comment_id pointing at the TOP-LEVEL
// comment it belongs to (even when the reply was aimed at another reply), so
// a conversation stays together under the comment that started it. Replies
// are listed under their root in date/time order.
//
// A reply whose root has since been removed (soft-deleted) is promoted to a
// top-level comment so it doesn't silently vanish.
export function groupThreads(comments) {
  const byId = new Map(comments.map(c => [c.id, c]))
  const roots = []
  const repliesByRoot = new Map()

  for (const c of comments) {
    if (c.parent_comment_id && byId.has(c.parent_comment_id)) {
      const list = repliesByRoot.get(c.parent_comment_id) || []
      list.push(c)
      repliesByRoot.set(c.parent_comment_id, list)
    } else {
      roots.push(c)
    }
  }

  const byDate = (a, b) => new Date(a.created_at) - new Date(b.created_at)
  return roots
    .sort(byDate)
    .map(root => ({ ...root, replies: (repliesByRoot.get(root.id) || []).sort(byDate) }))
}
