import { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { supabase } from '@/lib/supabase'
import { deleteStoragePhoto } from '@/lib/storage'
import { useAuth } from '@/context/AuthContext'
import { useToast } from '@/components/ui/Toast'
import { useImageUpload } from '@/hooks/useImageUpload'
import { formatUserText } from '@/lib/richText'
import { groupThreads } from '@/lib/commentThreads'
import { FormattingToolbar } from '@/components/ui/FormattingToolbar'
import BlogPoll, { PollEditor, emptyPollDraft, validatePollDraft, createPoll } from './BlogPoll'

// ─── Helpers ────────────────────────────────────────────────────────────────

// Fire-and-forget: let the post's original author know a comment was added.
// Never blocks the comment UI — the comment row is already saved, so a
// notification hiccup shouldn't look like a failed submission to the commenter.
const notifyCommentOwner = async (commentType, commentId) => {
  try {
    await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/notify-comment`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`,
          'apikey': import.meta.env.VITE_SUPABASE_ANON_KEY,
        },
        body: JSON.stringify({ commentType, commentId }),
      }
    )
  } catch (e) {
    console.error('notify-comment call failed:', e)
  }
}

const fmt = (ts) => {
  if (!ts) return ''
  const d = new Date(ts)
  const now = new Date()
  const diff = now - d
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  if (days < 7) return `${days}d ago`
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined })
}

const fmtDate = (ts) => {
  if (!ts) return ''
  return new Date(ts).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
}

// Poll snapshot for the post list: { [postId]: { question, totalVoters, options: [{id,label,count,pct}] } }
// with options sorted leader-first. The list card shows just the top two.
async function fetchPollSummaries(postIds) {
  const out = {}
  if (!postIds.length) return out
  const { data: polls } = await supabase.from('blog_polls').select('id, post_id, question').in('post_id', postIds)
  if (!polls?.length) return out
  const pollIds = polls.map(p => p.id)
  const [{ data: opts }, { data: votes }] = await Promise.all([
    supabase.from('blog_poll_options').select('id, poll_id, label').in('poll_id', pollIds).order('id', { ascending: true }),
    supabase.from('blog_poll_votes').select('poll_id, option_id, voter_id').in('poll_id', pollIds),
  ])
  polls.forEach(poll => {
    const pv = (votes || []).filter(v => v.poll_id === poll.id)
    const totalVoters = new Set(pv.map(v => v.voter_id)).size
    const options = (opts || []).filter(o => o.poll_id === poll.id).map(o => {
      const count = pv.filter(v => v.option_id === o.id).length
      return { id: o.id, label: o.label, count, pct: totalVoters ? Math.round((count / totalVoters) * 100) : 0 }
    })
    options.sort((a, b) => b.count - a.count || a.id - b.id)
    out[poll.post_id] = { question: poll.question, totalVoters, options }
  })
  return out
}

// ─── ReactionBar ────────────────────────────────────────────────────────────

function ReactionBar({ targetType, targetId, residentId, reactions, onReact, reactorNames }) {
  const likes = reactions.filter(r => r.target_type === targetType && r.target_id === targetId && r.reaction_type === 'like')
  const hearts = reactions.filter(r => r.target_type === targetType && r.target_id === targetId && r.reaction_type === 'heart')
  const myLike = likes.find(r => r.resident_id === residentId)
  const myHeart = hearts.find(r => r.resident_id === residentId)
  // Admin-only hover text listing who reacted (reactorNames is null for non-admins)
  const namesTitle = (list) => {
    if (!reactorNames || list.length === 0) return undefined
    return list.map(r => reactorNames[r.resident_id] || 'Unknown resident').sort().join('\n')
  }

  return (
    <div className="flex items-center gap-3">
      <button
        title={namesTitle(likes)}
        onClick={() => onReact(targetType, targetId, 'like', !!myLike)}
        className={`flex items-center gap-1 text-sm px-2 py-1 rounded-full transition-colors ${myLike ? 'bg-blue-100 text-blue-700 font-semibold' : 'text-gray-500 hover:bg-gray-100'}`}
      >
        👍 <span>{likes.length || ''}</span>
      </button>
      <button
        title={namesTitle(hearts)}
        onClick={() => onReact(targetType, targetId, 'heart', !!myHeart)}
        className={`flex items-center gap-1 text-sm px-2 py-1 rounded-full transition-colors ${myHeart ? 'bg-red-100 text-red-700 font-semibold' : 'text-gray-500 hover:bg-gray-100'}`}
      >
        ❤️ <span>{hearts.length || ''}</span>
      </button>
    </div>
  )
}

// ─── PostCard (list view) ────────────────────────────────────────────────────

function PostCard({ post, residentId, reactions, reactorNames, onReact, onOpen, isBlogAdmin, onRemove, onEdit, isOwnPost, onNavigateToEvent }) {
  const commentCount = post.comment_count || 0
  const commentsOff = post.comments_enabled === false
  const likeCount = reactions.filter(r => r.target_type === 'post' && r.target_id === post.id && r.reaction_type === 'like').length
  const heartCount = reactions.filter(r => r.target_type === 'post' && r.target_id === post.id && r.reaction_type === 'heart').length

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-5 hover:shadow-md transition-shadow">
      {/* Photo thumbnail */}
      {post.photo_url && (
        <div className="w-full h-40 overflow-hidden rounded-lg mb-4 bg-gray-100 cursor-pointer" onClick={() => onOpen(post)}>
          <img src={post.photo_url} alt={post.title} loading="lazy" className="w-full h-full object-contain" />
        </div>
      )}
      {/* Header */}
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="flex-1 min-w-0">
          <h3
            className="font-semibold text-gray-900 text-base cursor-pointer hover:text-blue-700 leading-snug"
            onClick={() => onOpen(post)}
          >
            {post.has_poll && '📊 '}{post.external_url && '🔗 '}{post.title}
          </h3>
          {post.calendar_event && (
            <button
              onClick={() => onNavigateToEvent(post.calendar_event.id)}
              className="mt-1 flex items-center gap-1 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2 py-0.5 w-fit hover:bg-amber-100 transition-colors"
            >
              <span>📅</span>
              <span className="truncate max-w-[200px]">{post.calendar_event.title}</span>
              <span className="text-amber-400">→</span>
            </button>
          )}
        </div>
        {(isBlogAdmin || isOwnPost) && (
          <div className="flex items-center gap-1 flex-shrink-0">
            {isOwnPost && (
              <button
                onClick={() => onEdit(post)}
                className="text-gray-400 hover:text-blue-500 transition-colors text-sm px-1"
                title="Edit post"
              >
                ✏️
              </button>
            )}
            <button
              onClick={() => onRemove(post)}
              className="text-gray-400 hover:text-red-500 transition-colors flex-shrink-0 text-sm"
              title="Remove post"
            >
              ✕
            </button>
          </div>
        )}
      </div>

      {/* Preview */}
      <p
        className="text-sm text-gray-600 line-clamp-2 mb-3 cursor-pointer"
        onClick={() => onOpen(post)}
      >
        {post.body}
      </p>

      {/* Poll snapshot: top two options, rest behind the post */}
      {post.poll_summary && post.poll_summary.options.length > 0 && (
        <div
          className="mb-3 rounded-lg border border-blue-100 bg-blue-50/40 px-3 py-2 cursor-pointer"
          onClick={() => onOpen(post)}
        >
          <p className="text-xs font-semibold text-gray-800 mb-1.5">
            📊 {post.poll_summary.question}
            <span className="font-normal text-gray-400"> · {post.poll_summary.totalVoters} {post.poll_summary.totalVoters === 1 ? 'vote' : 'votes'}</span>
          </p>
          <div className="space-y-1">
            {post.poll_summary.options.slice(0, 2).map(opt => (
              <div key={opt.id} className="relative rounded border border-gray-200 bg-white px-2 py-1 text-xs overflow-hidden">
                <span className="absolute inset-y-0 left-0 bg-blue-100" style={{ width: `${opt.pct}%` }} aria-hidden="true" />
                <span className="relative flex items-center justify-between gap-2">
                  <span className="text-gray-800 truncate">{opt.label}</span>
                  <span className="text-gray-500 flex-shrink-0">{opt.count} · {opt.pct}%</span>
                </span>
              </div>
            ))}
          </div>
          <p className="text-xs text-blue-600 mt-1.5">
            {post.poll_summary.options.length > 2
              ? `+${post.poll_summary.options.length - 2} more ${post.poll_summary.options.length - 2 === 1 ? 'option' : 'options'} — open the post to see all and vote`
              : 'Open the post to vote'}
          </p>
        </div>
      )}

      {/* Footer */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2 text-xs text-gray-400">
          <span className="font-medium text-gray-600">{post.author_name || 'Resident'}</span>
          <span>·</span>
          <span>{fmt(post.created_at)}</span>
          {(likeCount > 0 || heartCount > 0) && (
            <>
              <span>·</span>
              {likeCount > 0 && <span>👍 {likeCount}</span>}
              {heartCount > 0 && <span>❤️ {heartCount}</span>}
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => onOpen(post)}
            className="flex items-center gap-1.5 text-sm px-3 py-1 rounded-full border border-gray-200 text-gray-500 hover:border-blue-300 hover:text-blue-600 hover:bg-blue-50 transition-colors"
          >
            💬 <span>{commentsOff && commentCount === 0 ? 'Comments off' : `${commentCount} ${commentCount === 1 ? 'comment' : 'comments'}${commentsOff ? ' · closed' : ''}`}</span>
          </button>
          <ReactionBar
            targetType="post"
            targetId={post.id}
            residentId={residentId}
            reactions={reactions}
            reactorNames={reactorNames}
            onReact={onReact}
          />
        </div>
      </div>
    </div>
  )
}

// ─── PostModal (detail view) ─────────────────────────────────────────────────

function PostModal({ post, user, residentId, isBlogAdmin, reactions, reactorNames, onReact, onClose, onPostRemoved, onNavigateToEvent, onEdit, onCommentsToggled, toast }) {
  const [comments, setComments] = useState([])
  const [newComment, setNewComment] = useState('')
  const [loadingComments, setLoadingComments] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [reportReason, setReportReason] = useState('')
  const [showReport, setShowReport] = useState(false)
  const [reportTargetType, setReportTargetType] = useState(null)
  const [reportTargetId, setReportTargetId] = useState(null)
  const [lightboxUrl, setLightboxUrl] = useState(null)
  const [commentsEnabled, setCommentsEnabled] = useState(post.comments_enabled !== false)

  // Comment photo upload
  const [commentPhotoFile, setCommentPhotoFile] = useState(null)
  const [commentPhotoPreview, setCommentPhotoPreview] = useState(null)
  const commentPhotoRef = useRef(null)
  const newCommentRef = useRef(null)
  // Reply target: { rootId (top-level comment the thread hangs from), targetId (comment actually replied to), name }
  const [replyTo, setReplyTo] = useState(null)
  const { uploading: commentPhotoUploading, error: commentPhotoError, uploadImage: uploadCommentPhoto } = useImageUpload({
    bucket: 'blog-comments',
    maxDimension: 1200,
  })

  const fetchComments = useCallback(async () => {
    setLoadingComments(true)
    const { data, error } = await supabase
      .from('blog_comments')
      .select('id, body, photo_url, created_by, created_at, removed, parent_comment_id')
      .eq('post_id', post.id)
      .eq('removed', false)
      .order('created_at', { ascending: true })

    if (error) { setLoadingComments(false); return }

    // Fetch author names
    const userIds = [...new Set(data.map(c => c.created_by).filter(Boolean))]
    let nameMap = {}
    if (userIds.length > 0) {
      const { data: profiles } = await supabase
        .from('profiles')
        .select('id, names, surname')
        .in('id', userIds)
      if (profiles) {
        profiles.forEach(p => {
          const first = p.names?.split(' ')[0] || ''
          nameMap[p.id] = `${first} ${p.surname || ''}`.trim()
        })
      }
    }

    setComments(data.map(c => ({ ...c, author_name: nameMap[c.created_by] || 'Resident' })))
    setLoadingComments(false)
  }, [post.id])

  useEffect(() => { fetchComments() }, [fetchComments])

  const threads = groupThreads(comments)

  const startReply = (rootId, comment, isReply) => {
    const name = comment.author_name || 'Resident'
    setReplyTo({ rootId, targetId: comment.id, name })
    // Replying to a reply: tag who it's aimed at, since it sits in the same thread
    if (isReply) setNewComment(prev => (prev.trim() ? prev : `@${name} `))
    setTimeout(() => {
      const el = newCommentRef.current
      if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.focus() }
    }, 50)
  }

  const handleAddComment = async () => {
    if (!newComment.trim() || !commentsEnabled) return
    setSubmitting(true)

    let photo_url = null
    if (commentPhotoFile) {
      photo_url = await uploadCommentPhoto(commentPhotoFile)
      if (!photo_url) { setSubmitting(false); return }
    }

    const { data: inserted, error } = await supabase
      .from('blog_comments')
      .insert({ post_id: post.id, body: newComment.trim(), created_by: user.id, photo_url, parent_comment_id: replyTo?.rootId ?? null, reply_to_comment_id: replyTo?.targetId ?? null })
      .select('id')
      .single()
    setSubmitting(false)
    if (error) { toast.error('Could not add comment.'); return }
    setNewComment('')
    setReplyTo(null)
    setCommentPhotoFile(null)
    if (commentPhotoPreview) URL.revokeObjectURL(commentPhotoPreview)
    setCommentPhotoPreview(null)
    if (commentPhotoRef.current) commentPhotoRef.current.value = ''
    fetchComments()
    if (inserted?.id) notifyCommentOwner('blog', inserted.id)
  }

  const handleRemoveComment = async (comment) => {
    if (!window.confirm('Remove this comment?')) return
    const { error } = await supabase
      .from('blog_comments')
      .update({ removed: true })
      .eq('id', comment.id)
    if (error) { toast.error('Could not remove comment.'); return }
    deleteStoragePhoto(comment.photo_url, 'blog-comments')
    toast.success('Comment removed.')
    fetchComments()
  }

  const handleRemovePost = async () => {
    if (!window.confirm('Remove this post? This cannot be undone.')) return

    // Fetch comment photos before soft-deleting so we can clean them up
    const { data: commentPhotos } = await supabase
      .from('blog_comments')
      .select('photo_url')
      .eq('post_id', post.id)
      .eq('removed', false)

    // Soft-delete the post and any attached comments together
    const [{ error: postError }, { error: commentError }] = await Promise.all([
      supabase.from('blog_posts').update({ removed: true, calendar_event_id: null }).eq('id', post.id),
      supabase.from('blog_comments').update({ removed: true }).eq('post_id', post.id),
    ])
    if (postError || commentError) { toast.error('Could not remove post.'); return }

    // Clean up storage (fire and forget)
    deleteStoragePhoto(post.photo_url, 'blog-posts')
    commentPhotos?.forEach(c => deleteStoragePhoto(c.photo_url, 'blog-comments'))

    toast.success('Post removed.')
    onPostRemoved(post.id)
    onClose()
  }

  const openReport = (type, id) => {
    setReportTargetType(type)
    setReportTargetId(id)
    setReportReason('')
    setShowReport(true)
  }

  const submitReport = async () => {
    if (!reportReason.trim()) return
    const { error } = await supabase
      .from('blog_reports')
      .insert({ target_type: reportTargetType, target_id: reportTargetId, reported_by: user.id, reason: reportReason.trim() })
    if (error) { toast.error('Could not submit report.'); return }
    toast.success('Report submitted. Thank you.')
    setShowReport(false)
  }

  const isOwnPost = post.created_by === user.id
  const canRemovePost = isBlogAdmin || isOwnPost
  // Original poster or an admin can switch comments off / back on
  const canToggleComments = isBlogAdmin || isOwnPost

  const handleToggleComments = async () => {
    const next = !commentsEnabled
    const { data, error } = await supabase
      .from('blog_posts')
      .update({ comments_enabled: next })
      .eq('id', post.id)
      .select('id')
    if (error || !data || data.length === 0) { toast.error('Could not change the comment setting.'); return }
    setCommentsEnabled(next)
    onCommentsToggled?.(post.id, next)
    toast.success(next ? 'Comments turned on.' : 'Comments turned off.')
  }

  return (
    <div
      className="fixed inset-0 z-[1500] flex items-start justify-center p-4 pt-10 overflow-y-auto"
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <style>{`:root { --modal-z: 1500; }`}</style>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl mb-10">

        {/* Header */}
        <div className="flex items-start justify-between p-6 border-b border-gray-100">
          <div className="flex-1 min-w-0 pr-4">
            <h2 className="text-xl font-bold text-gray-900 leading-snug">{post.title}</h2>
            {post.calendar_event && (
              <button
                onClick={() => { onClose(); onNavigateToEvent(post.calendar_event.id) }}
                className="mt-2 flex items-center gap-1.5 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 w-fit hover:bg-amber-100 transition-colors"
              >
                <span>📅</span>
                <span>Related event: <strong>{post.calendar_event.title}</strong> · {fmtDate(post.calendar_event.event_date + 'T00:00:00')}</span>
                <span className="text-amber-400 ml-1">→</span>
              </button>
            )}
            <div className="mt-2 text-sm text-gray-400">
              <span className="font-medium text-gray-600">{post.author_name || 'Resident'}</span>
              <span className="mx-1">·</span>
              <span>{fmtDate(post.created_at)}</span>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {canToggleComments && (
              <button
                onClick={handleToggleComments}
                className="text-sm text-gray-500 hover:text-gray-800 px-2 py-1 rounded hover:bg-gray-100 transition-colors"
                title={commentsEnabled ? 'Stop new comments on this post' : 'Allow comments on this post again'}
              >
                {commentsEnabled ? '🔕 Turn off comments' : '💬 Turn on comments'}
              </button>
            )}
            {isOwnPost && (
              <button onClick={() => { onClose(); onEdit(post) }} className="text-sm text-blue-600 hover:text-blue-800 px-2 py-1 rounded hover:bg-blue-50 transition-colors">
                ✏️ Edit
              </button>
            )}
            {canRemovePost && (
              <button onClick={handleRemovePost} className="text-sm text-red-500 hover:text-red-700 px-2 py-1 rounded hover:bg-red-50 transition-colors">
                Remove post
              </button>
            )}
            {!isOwnPost && (
              <button onClick={() => openReport('post', post.id)} className="text-sm text-gray-400 hover:text-gray-600 px-2 py-1 rounded hover:bg-gray-100 transition-colors">
                🚩 Report
              </button>
            )}
            <button onClick={onClose} aria-label="Close post" className="text-gray-400 hover:text-gray-700 text-xl leading-none ml-1">✕</button>
          </div>
        </div>

        {/* Body */}
        <div className="p-6 border-b border-gray-100">
          {post.photo_url && (
            <img
              src={post.photo_url}
              alt={post.title}
              className="w-full max-h-72 object-contain rounded-xl mb-4 bg-gray-100 cursor-pointer"
              onClick={() => setLightboxUrl(post.photo_url)}
            />
          )}
          <p
            className="text-gray-800 whitespace-pre-wrap leading-relaxed"
            dangerouslySetInnerHTML={{ __html: formatUserText(post.body) }}
          />

          {/* External link */}
          {post.external_url && (
            <a
              href={post.external_url}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-4 flex items-center gap-2 text-sm text-blue-600 hover:text-blue-800 underline underline-offset-2"
            >
              <svg className="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
              </svg>
              <span className="break-all">{post.external_link_text || post.external_url}</span>
            </a>
          )}

          <BlogPoll postId={post.id} userId={user.id} isOwner={isOwnPost} toast={toast} />

          <div className="mt-4">
            <ReactionBar
              targetType="post"
              targetId={post.id}
              residentId={residentId}
              reactions={reactions}
              reactorNames={reactorNames}
              onReact={onReact}
            />
          </div>
        </div>

        {/* Comments */}
        <div className="p-6">
          <h3 className="font-semibold text-gray-700 mb-4">
            Comments {!loadingComments && `(${comments.length})`}
          </h3>

          {loadingComments ? (
            <p className="text-sm text-gray-400">Loading comments…</p>
          ) : comments.length === 0 ? (
            <p className="text-sm text-gray-400 italic mb-4">{commentsEnabled ? 'No comments yet — be the first!' : 'No comments were left on this post.'}</p>
          ) : (
            <div className="space-y-4 mb-4">
              {threads.map(thread => {
 const renderOne = (comment, isReply = false) => {
                const isOwnComment = comment.created_by === user.id
                const canRemoveComment = isBlogAdmin || isOwnComment
                return (
                  <div key={comment.id} className="flex gap-3">
                    <div className="w-8 h-8 rounded-full bg-blue-100 flex items-center justify-center text-sm font-semibold text-blue-700 flex-shrink-0 mt-0.5">
                      {(comment.author_name || 'R')[0].toUpperCase()}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="bg-gray-50 rounded-xl px-4 py-3">
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <span className="text-sm font-semibold text-gray-700">{comment.author_name || 'Resident'}</span>
                          <span className="text-xs text-gray-400">{fmt(comment.created_at)}</span>
                        </div>
                        <p
                          className="text-sm text-gray-800 whitespace-pre-wrap"
                          dangerouslySetInnerHTML={{ __html: formatUserText(comment.body) }}
                        />
                        {comment.photo_url && (
                          <img
                            src={comment.photo_url}
                            alt="Comment attachment"
                            loading="lazy"
                            className="mt-2 rounded-lg max-h-48 object-contain w-full bg-gray-100 cursor-pointer"
                            onClick={() => setLightboxUrl(comment.photo_url)}
                          />
                        )}
                      </div>
                      <div className="flex items-center gap-3 mt-1.5 pl-1">
                        <ReactionBar
                          targetType="comment"
                          targetId={comment.id}
                          residentId={residentId}
                          reactions={reactions}
                          reactorNames={reactorNames}
                          onReact={onReact}
                        />
                        {commentsEnabled && (
  <button onClick={() => startReply(thread.id, comment, isReply)} className="text-xs text-gray-500 hover:text-blue-700 font-medium">
    ↩ Reply
  </button>
)}
{!isOwnComment && (
                          <button onClick={() => openReport('comment', comment.id)} className="text-xs text-gray-400 hover:text-gray-600">
                            🚩
                          </button>
                        )}
                        {canRemoveComment && (
                          <button onClick={() => handleRemoveComment(comment)} className="text-xs text-red-400 hover:text-red-600">
                            Remove
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )
              }
  return (
    <div key={thread.id}>
      {renderOne(thread, false)}
      {thread.replies.length > 0 && (
        <div className="ml-5 mt-2 pl-3 border-l-2 border-gray-200 space-y-3">
          {thread.replies.map(r => renderOne(r, true))}
        </div>
      )}
    </div>
  )
              })}
            </div>
          )}

          {/* New comment input (hidden when comments are turned off) */}
          {!commentsEnabled ? (
            <p className="text-sm text-gray-500 bg-gray-50 border border-gray-200 rounded-xl px-4 py-3">
              🔕 Comments have been turned off for this post.
            </p>
          ) : (
          <div className="flex gap-3">
            <div className="w-8 h-8 rounded-full bg-amber-100 flex items-center justify-center text-sm font-semibold text-amber-700 flex-shrink-0 mt-1">
              {(post.author_name || 'Y')[0].toUpperCase()}
            </div>
            <div className="flex-1">
              {replyTo && (
  <div className="flex items-center justify-between text-xs text-blue-700 bg-blue-50 rounded-lg px-3 py-1.5 mb-1.5">
    <span>↩ Replying to <strong>{replyTo.name}</strong></span>
    <button type="button" onClick={() => setReplyTo(null)} className="underline">Cancel</button>
  </div>
)}
<FormattingToolbar textareaRef={newCommentRef} onChange={setNewComment} />
              <textarea
                ref={newCommentRef}
                value={newComment}
                onChange={e => setNewComment(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) handleAddComment() }}
                placeholder={replyTo ? `Reply to ${replyTo.name}…` : 'Add a comment…'}
                aria-label="Add a comment"
                rows={2}
                className="w-full border border-gray-200 rounded-xl px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-300"
              />
              {/* Comment photo preview */}
              {commentPhotoPreview && (
                <div className="relative mt-2 rounded-lg overflow-hidden border border-gray-200 w-32">
                  <img src={commentPhotoPreview} alt="Preview" className="w-full h-20 object-contain bg-gray-100" />
                  <button
                    onClick={() => { setCommentPhotoFile(null); URL.revokeObjectURL(commentPhotoPreview); setCommentPhotoPreview(null); if (commentPhotoRef.current) commentPhotoRef.current.value = '' }}
                    className="absolute top-1 right-1 bg-white bg-opacity-90 rounded-full w-5 h-5 flex items-center justify-center text-gray-700 text-xs font-bold shadow"
                  >×</button>
                </div>
              )}
              {commentPhotoError && <p className="text-xs text-red-500 mt-1">{commentPhotoError}</p>}

              <div className="flex items-center justify-between mt-1">
                <div className="flex items-center gap-3">
                  <span className="text-xs text-gray-400">Ctrl+Enter to submit</span>
                  <button
                    type="button"
                    onClick={() => commentPhotoRef.current?.click()}
                    className="text-xs text-gray-400 hover:text-gray-600 transition"
                    title="Add photo"
                    aria-label="Add photo"
                    title="Add photo"
                  >📷</button>
                  <input
                    ref={commentPhotoRef}
                    type="file"
                    accept="image/jpeg,image/jpg,image/png,image/webp"
                    className="hidden"
                    onChange={e => { const f = e.target.files?.[0]; if (!f) return; setCommentPhotoFile(f); setCommentPhotoPreview(URL.createObjectURL(f)) }}
                  />
                </div>
                <button
                  onClick={handleAddComment}
                  disabled={submitting || commentPhotoUploading || !newComment.trim()}
                  className="text-sm bg-blue-700 text-white px-4 py-1.5 rounded-lg hover:bg-blue-800 disabled:opacity-50 transition-colors"
                >
                  {commentPhotoUploading ? 'Uploading…' : submitting ? 'Posting…' : 'Post'}
                </button>
              </div>
            </div>
          </div>
          )}
        </div>
      </div>

      {/* Report modal */}
      {showReport && (
        <div
          className="fixed inset-0 flex items-center justify-center p-4"
          style={{ zIndex: 1600, backgroundColor: 'rgba(0,0,0,0.5)' }}
          onClick={e => { if (e.target === e.currentTarget) setShowReport(false) }}
        >
          <div className="bg-white rounded-2xl shadow-2xl p-6 w-full max-w-sm">
            <h3 className="font-bold text-gray-900 mb-1">Report {reportTargetType}</h3>
            <p className="text-sm text-gray-500 mb-3">Tell us why this content is inappropriate.</p>
            <textarea
              value={reportReason}
              onChange={e => setReportReason(e.target.value)}
              placeholder="Reason…"
              aria-label="Report reason"
              rows={3}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-300 mb-4"
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowReport(false)} className="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded-lg">Cancel</button>
              <button
                onClick={submitReport}
                disabled={!reportReason.trim()}
                className="px-4 py-2 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
              >
                Submit Report
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Photo lightbox */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 flex items-center justify-center p-4"
          style={{ zIndex: 1700, backgroundColor: 'rgba(0,0,0,0.9)' }}
          onClick={() => setLightboxUrl(null)}
        >
          <button
            onClick={() => setLightboxUrl(null)}
            aria-label="Close photo"
            className="absolute top-4 right-4 text-white text-3xl leading-none hover:text-gray-300"
          >
            ✕
          </button>
          <img
            src={lightboxUrl}
            alt="Full size"
            className="max-w-full max-h-full object-contain"
            onClick={e => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  )
}

// ─── Add / Edit Post Modal ────────────────────────────────────────────────────

function AddPostModal({ user, onClose, onSaved, toast, editPost = null }) {
  const isEditMode = editPost !== null
  // A post can only ever have one poll; once it has one, options are added from the post view
  const showPollEditor = !editPost?.has_poll
  const [pollDraft, setPollDraft] = useState(emptyPollDraft())
  const [commentsEnabled, setCommentsEnabled] = useState(editPost?.comments_enabled !== false)
  const [title, setTitle] = useState(editPost?.title ?? '')
  const [body, setBody] = useState(editPost?.body ?? '')
  const bodyRef = useRef(null)
  const [linkedEventId, setLinkedEventId] = useState(editPost?.calendar_event_id ? String(editPost.calendar_event_id) : '')
  const [externalUrl, setExternalUrl] = useState(editPost?.external_url || '')
  const [externalLinkText, setExternalLinkText] = useState(editPost?.external_link_text || '')
  const [events, setEvents] = useState([])
  const [saving, setSaving] = useState(false)

  // Photo upload
  const [photoFile, setPhotoFile] = useState(null)
  const [photoPreview, setPhotoPreview] = useState(editPost?.photo_url ?? null)
  const existingPhotoUrl = editPost?.photo_url ?? null
  const fileInputRef = useRef(null)
  const { uploading: photoUploading, error: photoError, uploadImage } = useImageUpload({
    bucket: 'blog-posts',
    maxDimension: 1200,
  })

  useEffect(() => {
    // Load recent + upcoming events for linking
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() - 30)
    supabase
      .from('calendar_events')
      .select('id, title, event_date')
      .eq('removed', false)
      .gte('event_date', cutoff.toISOString().split('T')[0])
      .order('event_date', { ascending: false })
      .limit(50)
      .then(({ data }) => setEvents(data || []))
  }, [])

  const handleSave = async () => {
    if (!title.trim() || !body.trim()) return

    let pollInput = null
    if (showPollEditor && pollDraft.enabled) {
      const v = validatePollDraft(pollDraft)
      if (v.error) { toast.error(v.error); return }
      pollInput = v
    }

    // Validate URL if provided
    let external_url = null
    if (externalUrl.trim()) {
      try {
        const url = externalUrl.trim()
        const withProtocol = url.startsWith('http') ? url : 'https://' + url
        new URL(withProtocol)
        external_url = withProtocol
      } catch {
        toast.error('Please enter a valid URL')
        return
      }
    }

    setSaving(true)

    // Resolve photo_url
    let photo_url = null
    if (photoFile) {
      photo_url = await uploadImage(photoFile)
      if (!photo_url) { setSaving(false); return }
    } else if (photoPreview && photoPreview === existingPhotoUrl) {
      photo_url = existingPhotoUrl // unchanged
    }
    // if photoPreview is null → photo removed → photo_url stays null

    if (isEditMode) {
      const { error } = await supabase
        .from('blog_posts')
        .update({
          title: title.trim(), body: body.trim(), photo_url,
          calendar_event_id: linkedEventId ? parseInt(linkedEventId) : null,
          external_url,
          external_link_text: external_url ? (externalLinkText.trim() || null) : null,
          comments_enabled: commentsEnabled,
          edited_at: new Date().toISOString(), // surfaces in the evening digest as an updated post
        })
        .eq('id', editPost.id)
      if (error) { setSaving(false); toast.error('Could not update post.'); return }
      if (pollInput && !(await createPoll(editPost.id, user.id, pollInput))) {
        toast.error('Post updated, but the poll could not be added.')
      }
      setSaving(false)
      // Clean up old photo from storage if replaced or removed
      if (existingPhotoUrl && existingPhotoUrl !== photo_url) {
        deleteStoragePhoto(existingPhotoUrl, 'blog-posts')
      }
      toast.success('Post updated!')
    } else {
      const payload = {
        title: title.trim(),
        body: body.trim(),
        created_by: user.id,
        calendar_event_id: linkedEventId ? parseInt(linkedEventId) : null,
        photo_url,
        external_url,
        external_link_text: external_url ? (externalLinkText.trim() || null) : null,
        comments_enabled: commentsEnabled,
      }
      const { data: created, error } = await supabase.from('blog_posts').insert(payload).select('id').single()
      if (error || !created) { setSaving(false); toast.error('Could not save post.'); return }
      if (pollInput && !(await createPoll(created.id, user.id, pollInput))) {
        toast.error('Post published, but the poll could not be added. Edit the post to try again.')
      } else {
        toast.success('Post published!')
      }
      setSaving(false)
    }

    onSaved()
    onClose()
  }

  return (
    <div
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{ zIndex: 1500, backgroundColor: 'rgba(0,0,0,0.5)' }}
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
    >
      <style>{`:root { --modal-z: 1500; }`}</style>
      {/* Fixed-height card: header and Publish bar stay put, only the form scrolls */}
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col" style={{ maxHeight: '90dvh' }}>
        <div className="flex items-center justify-between p-6 border-b border-gray-100 flex-shrink-0">
          <h2 className="text-xl font-bold text-gray-900">{isEditMode ? 'Edit Post' : 'New Post'}</h2>
          <button onClick={onClose} aria-label="Close" className="text-gray-400 hover:text-gray-700 text-xl">✕</button>
        </div>
        <div className="p-6 space-y-4 overflow-y-auto flex-1 min-h-0">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Title <span className="text-red-500">*</span></label>
            <input
              type="text"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="Give your post a title…"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-300"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Body <span className="text-red-500">*</span></label>
            <FormattingToolbar textareaRef={bodyRef} onChange={setBody} />
            <textarea
              ref={bodyRef}
              value={body}
              onChange={e => setBody(e.target.value)}
              placeholder="Write your post…"
              rows={6}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-300"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Link to Calendar Event <span className="text-gray-400 font-normal">(optional)</span>
            </label>
            <select
              value={linkedEventId}
              onChange={e => setLinkedEventId(e.target.value)}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-300 bg-white"
            >
              <option value="">— No linked event —</option>
              {events.map(ev => (
                <option key={ev.id} value={ev.id}>
                  {ev.title} ({new Date(ev.event_date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })})
                </option>
              ))}
            </select>
            <p className="text-xs text-gray-400 mt-1">Shows events from the last 30 days and upcoming.</p>
          </div>

          {/* External URL */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              External Link <span className="text-gray-400 font-normal">(optional)</span>
            </label>
            <input
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-300"
              value={externalUrl}
              onChange={e => setExternalUrl(e.target.value)}
              placeholder="https://example.com"
            />
            <p className="text-xs text-gray-400 mt-1">Link to an external website, ticketing page, or more info</p>
            {externalUrl.trim() && (
              <div className="mt-3">
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Link Text <span className="text-gray-400 font-normal">(optional)</span>
                </label>
                <input
                  className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-300"
                  value={externalLinkText}
                  onChange={e => setExternalLinkText(e.target.value)}
                  maxLength={100}
                  placeholder="e.g. Pay via Venmo"
                />
                <p className="text-xs text-gray-400 mt-1">What the link should say. If left blank, the web address is shown.</p>
              </div>
            )}
          </div>

          {/* Poll */}
          {showPollEditor ? (
            <PollEditor draft={pollDraft} onChange={setPollDraft} />
          ) : (
            <p className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
              📊 This post has a poll. Open the post to add more options.
            </p>
          )}

          {/* Comments on/off */}
          <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
            <input
              type="checkbox"
              checked={commentsEnabled}
              onChange={e => setCommentsEnabled(e.target.checked)}
              className="rounded border-gray-300"
            />
            Allow comments on this post
          </label>

          {/* Photo upload */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Photo <span className="text-gray-400 font-normal">(optional)</span></label>
            {photoPreview ? (
              <div className="relative rounded-lg overflow-hidden border border-gray-200">
                <img src={photoPreview} alt="Preview" className="w-full max-h-48 object-contain bg-gray-100" />
                <button
                  type="button"
                  onClick={() => { setPhotoFile(null); if (photoPreview && photoPreview !== existingPhotoUrl) URL.revokeObjectURL(photoPreview); setPhotoPreview(null); if (fileInputRef.current) fileInputRef.current.value = '' }}
                  className="absolute top-2 right-2 bg-white bg-opacity-90 rounded-full w-7 h-7 flex items-center justify-center shadow text-gray-700 font-bold text-sm"
                >×</button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-full border border-dashed border-gray-300 rounded-lg px-4 py-3 bg-gray-50 hover:bg-gray-100 transition flex flex-col items-center gap-1 cursor-pointer"
              >
                <span className="text-xl">📷</span>
                <span className="text-sm text-gray-500">Click to add a photo</span>
                <span className="text-xs text-gray-400">JPEG, PNG or WebP · max 5 MB</span>
              </button>
            )}
            <input ref={fileInputRef} type="file" accept="image/jpeg,image/jpg,image/png,image/webp" className="hidden"
              onChange={e => { const f = e.target.files?.[0]; if (!f) return; setPhotoFile(f); setPhotoPreview(URL.createObjectURL(f)) }} />
            {photoError && <p className="text-xs text-red-500 mt-1">{photoError}</p>}
          </div>
        </div>
        <div className="flex justify-end gap-3 p-6 border-t border-gray-100 flex-shrink-0">
          <button onClick={onClose} className="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded-lg">Cancel</button>
          <button
            onClick={handleSave}
            disabled={saving || photoUploading || !title.trim() || !body.trim()}
            className="px-5 py-2 text-sm bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-50 transition-colors"
          >
            {photoUploading ? 'Uploading photo…' : saving ? 'Saving…' : isEditMode ? 'Save Changes' : 'Publish Post'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Main Component ──────────────────────────────────────────────────────────

export default function CommunityBlog() {
  const { user, profile, isAdmin: isSuperAdmin } = useAuth()
  const toast = useToast()
  const navigate = useNavigate()

  const [posts, setPosts] = useState([])
  const [reactions, setReactions] = useState([])
  const [reactorNames, setReactorNames] = useState(null) // admin-only: resident_id -> name
  const [residentId, setResidentId] = useState(null)
  const [isBlogAdmin, setIsBlogAdmin] = useState(false)
  const [loading, setLoading] = useState(true)

  const [selectedPost, setSelectedPost] = useState(null)
  const [showAddPost, setShowAddPost] = useState(false)
  const [editPost, setEditPost] = useState(null)
  const [search, setSearch] = useState('')

  const [searchParams, setSearchParams] = useSearchParams()

  const handleNavigateToEvent = (eventId) => {
    navigate(`/apps/calendar?openEvent=${eventId}`)
  }

  // ── Auto-open post from ?openPost=id (linked from a comment-notification email) ──
  useEffect(() => {
    const openId = searchParams.get('openPost')
    if (!openId || loading || posts.length === 0) return
    const match = posts.find(p => p.id === parseInt(openId))
    if (match) {
      setSelectedPost(match)
      setSearchParams({}, { replace: true }) // clean up URL after opening
    }
  }, [searchParams, posts, loading, setSearchParams])

  // ── Fetch resident_id & role ──────────────────────────────────────────────
  useEffect(() => {
    if (!user) return
    const loadMeta = async () => {
      // resident_id from profile
      const { data: p } = await supabase
        .from('profiles')
        .select('resident_id')
        .eq('id', user.id)
        .single()
      if (p) setResidentId(p.resident_id)

      // blog admin?
      const { data: access } = await supabase
        .from('app_access')
        .select('app_id, role')
        .eq('user_id', user.id)
      if (access) {
        const isAdmin = isSuperAdmin || access.some(a => a.app_id === 'admin') ||
          access.some(a => a.app_id === 'blog' && a.role === 'admin')
        setIsBlogAdmin(isAdmin)
      }
    }
    loadMeta()
  }, [user, isSuperAdmin])

  // ── Fetch posts ───────────────────────────────────────────────────────────
  const fetchPosts = useCallback(async () => {
    setLoading(true)
    const { data, error } = await supabase
      .from('blog_posts')
      .select(`
        id, title, body, photo_url, external_url, external_link_text, created_by, created_at, locked, removed, comments_enabled,
        calendar_event_id,
        calendar_events ( id, title, event_date )
      `)
      .eq('removed', false)
      .order('created_at', { ascending: false })

    if (error) { setLoading(false); return }

    // comment counts
    const postIds = data.map(p => p.id)
    let countMap = {}
    if (postIds.length > 0) {
      const { data: counts } = await supabase
        .from('blog_comments')
        .select('post_id')
        .in('post_id', postIds)
        .eq('removed', false)
      if (counts) {
        counts.forEach(c => { countMap[c.post_id] = (countMap[c.post_id] || 0) + 1 })
      }
    }

    // poll snapshots (drive the 📊 badge and the top-two summary on each card)
    const pollMap = await fetchPollSummaries(postIds)

    // author names
    const userIds = [...new Set(data.map(p => p.created_by).filter(Boolean))]
    let nameMap = {}
    if (userIds.length > 0) {
      const { data: profiles } = await supabase
        .from('profiles')
        .select('id, names, surname')
        .in('id', userIds)
      if (profiles) {
        profiles.forEach(p => {
          const first = p.names?.split(' ')[0] || ''
          nameMap[p.id] = `${first} ${p.surname || ''}`.trim()
        })
      }
    }

    const enriched = data.map(p => ({
      ...p,
      comment_count: countMap[p.id] || 0,
      has_poll: !!pollMap[p.id],
      poll_summary: pollMap[p.id] || null,
      author_name: nameMap[p.created_by] || 'Resident',
      calendar_event: p.calendar_events || null,
    }))

    setPosts(enriched)
    setLoading(false)
  }, [])

  // ── Fetch reactions ───────────────────────────────────────────────────────
  const fetchReactions = useCallback(async () => {
    const { data } = await supabase
      .from('blog_reactions')
      .select('id, target_type, target_id, resident_id, reaction_type')
    setReactions(data || [])
  }, [])

  useEffect(() => {
    fetchPosts()
    fetchReactions()
  }, [fetchPosts, fetchReactions])

  // ── Admin-only: map resident_id -> name for the reaction hover text ───────
  useEffect(() => {
    if (!isBlogAdmin) { setReactorNames(null); return }
    let cancelled = false
    ;(async () => {
      const { data } = await supabase
        .from('profiles')
        .select('resident_id, names, surname')
        .not('resident_id', 'is', null)
      if (cancelled || !data) return
      const map = {}
      data.forEach(p => {
        const first = p.names?.split(' ')[0] || ''
        const name = `${first} ${p.surname || ''}`.trim()
        if (name) map[p.resident_id] = name
      })
      setReactorNames(map)
    })()
    return () => { cancelled = true }
  }, [isBlogAdmin])

  // ── React handler ─────────────────────────────────────────────────────────
  const handleReact = async (targetType, targetId, reactionType, alreadyReacted) => {
    if (!residentId) return
    if (alreadyReacted) {
      await supabase
        .from('blog_reactions')
        .delete()
        .eq('target_type', targetType)
        .eq('target_id', targetId)
        .eq('resident_id', residentId)
        .eq('reaction_type', reactionType)
    } else {
      // Upsert — replace any existing reaction from this resident on this target
      await supabase
        .from('blog_reactions')
        .upsert(
          { target_type: targetType, target_id: targetId, resident_id: residentId, reaction_type: reactionType },
          { onConflict: 'target_type,target_id,resident_id' }
        )
    }
    fetchReactions()
  }

  // ── Remove post ───────────────────────────────────────────────────────────
  const handleRemovePost = async (post) => {
    if (!window.confirm('Remove this post?')) return

    // Fetch comment photos before soft-deleting
    const { data: commentPhotos } = await supabase
      .from('blog_comments')
      .select('photo_url')
      .eq('post_id', post.id)
      .eq('removed', false)

    const [{ error: postError }, { error: commentError }] = await Promise.all([
      supabase.from('blog_posts').update({ removed: true, calendar_event_id: null }).eq('id', post.id),
      supabase.from('blog_comments').update({ removed: true }).eq('post_id', post.id),
    ])
    if (postError || commentError) { toast.error('Could not remove post.'); return }

    // Clean up storage (fire and forget)
    deleteStoragePhoto(post.photo_url, 'blog-posts')
    commentPhotos?.forEach(c => deleteStoragePhoto(c.photo_url, 'blog-comments'))

    toast.success('Post removed.')
    setPosts(prev => prev.filter(p => p.id !== post.id))
  }

  // ── Comments on/off (keeps the list in step with the open post) ──────────
  const handleCommentsToggled = (postId, enabled) => {
    setPosts(prev => prev.map(p => (p.id === postId ? { ...p, comments_enabled: enabled } : p)))
  }

  // Re-read poll tallies after the post view closes so the list card shows fresh votes
  const refreshPollSummaries = async () => {
    const ids = posts.filter(p => p.has_poll).map(p => p.id)
    if (ids.length === 0) return
    const m = await fetchPollSummaries(ids)
    setPosts(prev => prev.map(p => (p.has_poll && m[p.id] ? { ...p, poll_summary: m[p.id] } : p)))
  }

  // ── Filter ────────────────────────────────────────────────────────────────
  const filtered = posts.filter(p =>
    !search || p.title.toLowerCase().includes(search.toLowerCase()) || p.body.toLowerCase().includes(search.toLowerCase())
  )

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Top bar */}
      <div className="bg-white border-b border-gray-200 sticky top-0 z-10 shadow-sm">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center gap-3">
          <div className="flex-1 relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">🔍</span>
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search posts…"
              aria-label="Search posts"
              className="..."
            />
          </div>
          <button
            onClick={() => setShowAddPost(true)}
            className="bg-blue-700 text-white px-4 py-2 rounded-full text-sm font-medium hover:bg-blue-800 transition-colors flex items-center gap-1.5 flex-shrink-0"
          >
            <span className="text-base leading-none">✏️</span> Write Post
          </button>
        </div>
      </div>

      {/* Content */}
      <div className="max-w-3xl mx-auto px-4 py-6">
        {loading ? (
          <div className="text-center py-16 text-gray-400">Loading posts…</div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-16">
            <div className="text-4xl mb-3">📝</div>
            <p className="text-gray-500 font-medium">
              {search ? 'No posts match your search.' : 'No posts yet — be the first to write one!'}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {filtered.map(post => (
              <PostCard
                key={post.id}
                post={post}
                residentId={residentId}
                reactions={reactions}
                reactorNames={reactorNames}
                onReact={handleReact}
                onOpen={setSelectedPost}
                isBlogAdmin={isBlogAdmin}
                onRemove={handleRemovePost}
                onEdit={p => setEditPost(p)}
                isOwnPost={post.created_by === user?.id}
                onNavigateToEvent={handleNavigateToEvent}
              />
            ))}
          </div>
        )}
      </div>

      {/* Post detail modal */}
      {selectedPost && (
        <PostModal
          post={selectedPost}
          user={user}
          residentId={residentId}
          isBlogAdmin={isBlogAdmin}
          reactions={reactions}
          reactorNames={reactorNames}
          onReact={handleReact}
          onClose={() => { setSelectedPost(null); refreshPollSummaries() }}
          onEdit={p => { setSelectedPost(null); setEditPost(p) }}
          onCommentsToggled={handleCommentsToggled}
          onPostRemoved={id => {
            setPosts(prev => prev.filter(p => p.id !== id))
            setSelectedPost(null)
          }}
          onNavigateToEvent={handleNavigateToEvent}
          toast={toast}
        />
      )}

      {/* Add post modal */}
      {showAddPost && (
        <AddPostModal
          user={user}
          onClose={() => setShowAddPost(false)}
          onSaved={fetchPosts}
          toast={toast}
        />
      )}

      {/* Edit post modal */}
      {editPost && (
        <AddPostModal
          user={user}
          editPost={editPost}
          onClose={() => setEditPost(null)}
          onSaved={() => { setEditPost(null); fetchPosts() }}
          toast={toast}
        />
      )}
    </div>
  )
}
