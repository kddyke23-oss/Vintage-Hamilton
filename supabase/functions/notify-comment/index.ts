// notify-comment
// Called (fire-and-forget, authenticated) right after a new blog_comments or
// calendar_comments row is inserted. Queues a notification for the ORIGINAL
// post/event author — and, for replies, the author of the comment replied to
// plus the thread's starter — that something new is waiting for them. Never
// queued for the commenter themselves; each person gets at most one item.
//
// As of the notification-queue rework, this no longer emails immediately —
// it inserts into `pending_notifications`, which `send-daily-notifications`
// flushes once a day into one combined email per resident. See
// supabase/functions/_shared/notify-queue.ts for why.
//
// Deploy with: supabase functions deploy notify-comment --no-verify-jwt
// (per BRAIN "Supabase deploy gotcha" — Vintage@Hamilton functions called from
// the authenticated frontend are still deployed with --no-verify-jwt, since a
// plain `deploy` re-enables legacy-secret JWT verification and 401s the call.)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { enqueueNotifications } from '../_shared/notify-queue.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const SITE_URL = 'https://vintageathamilton.com'

function truncate(text: string, max: number): string {
  const clean = (text || '').trim()
  return clean.length > max ? clean.slice(0, max).trim() + '…' : clean
}

function esc(text: string): string {
  return (text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function buildCommentFragment(opts: {
  commenterName: string
  actionText: string    // e.g. "commented on your blog post" / "replied to your comment"
  bodySnippet: string
}): string {
  const { commenterName, actionText, bodySnippet } = opts
  return `<p style="margin:0 0 6px;font-size:14px;color:#666;">
      <strong>${esc(commenterName)}</strong> ${actionText}:
    </p>
    <p style="margin:0;padding:12px 14px;background:#F5F7FA;border-left:3px solid #C9922A;border-radius:4px;color:#444;font-size:14px;line-height:1.5;">
      "${esc(bodySnippet)}"
    </p>`
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { autoRefreshToken: false, persistSession: false } }
    )

    const { commentType, commentId } = await req.json()
    if (!commentType || !['blog', 'calendar'].includes(commentType)) {
      throw new Error('commentType must be "blog" or "calendar"')
    }
    if (!commentId) throw new Error('commentId is required')

    const isBlog = commentType === 'blog'
    const commentTable = isBlog ? 'blog_comments' : 'calendar_comments'
    const parentTable = isBlog ? 'blog_posts' : 'calendar_events'
    const parentIdCol = isBlog ? 'post_id' : 'event_id'
    const parentLabel = isBlog ? 'Blog Post' : 'Calendar Event'
    const linkPath = isBlog ? '/apps/blog?openPost=' : '/apps/calendar?openEvent='

    // 1. Load the comment (service role — bypasses RLS)
    const { data: comment, error: commentErr } = await supabaseAdmin
      .from(commentTable)
      .select(`id, body, created_by, parent_comment_id, reply_to_comment_id, ${parentIdCol}`)
      .eq('id', commentId)
      .maybeSingle()
    if (commentErr) throw commentErr
    if (!comment) throw new Error('Comment not found')

    const parentId = comment[parentIdCol]

    // 2. Load the parent post/event
    const { data: parent, error: parentErr } = await supabaseAdmin
      .from(parentTable)
      .select('id, title, created_by')
      .eq('id', parentId)
      .maybeSingle()
    if (parentErr) throw parentErr
    if (!parent) throw new Error('Parent post/event not found')

    // 3. Work out who to notify (never the commenter themselves), one reason
    //    per person, strongest first:
    //      reply   — you wrote the comment that was just replied to
    //      thread  — you started the thread (root comment) that got a reply
    //      owner   — it's your post/event
    type Reason = 'reply' | 'thread' | 'owner'
    const reasonByUser = new Map<string, Reason>()
    const rank: Record<Reason, number> = { reply: 3, thread: 2, owner: 1 }
    const addRecipient = (userId: string | null | undefined, reason: Reason) => {
      if (!userId || userId === comment.created_by) return
      const existing = reasonByUser.get(userId)
      if (!existing || rank[reason] > rank[existing]) reasonByUser.set(userId, reason)
    }

    if (comment.parent_comment_id) {
      // The comment actually answered (may itself be a reply) and the thread root
      const lookupIds = [comment.reply_to_comment_id, comment.parent_comment_id].filter(Boolean)
      const { data: related, error: relErr } = await supabaseAdmin
        .from(commentTable)
        .select('id, created_by')
        .in('id', lookupIds)
      if (relErr) throw relErr
      const authorOf = (id: unknown) => related?.find((r) => r.id === id)?.created_by
      // Replying straight to the root (no reply_to recorded) counts as replying to it
      addRecipient(authorOf(comment.reply_to_comment_id ?? comment.parent_comment_id), 'reply')
      addRecipient(authorOf(comment.parent_comment_id), 'thread')
    }
    addRecipient(parent.created_by, 'owner')

    if (reasonByUser.size === 0) {
      return new Response(JSON.stringify({ success: true, queued: 0, reason: 'nobody_to_notify' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // 4. Load commenter's display name + recipients' emails
    const { data: profiles, error: profErr } = await supabaseAdmin
      .from('profiles')
      .select('id, names, surname, emails')
      .in('id', [comment.created_by, ...reasonByUser.keys()])
    if (profErr) throw profErr

    const commenterProfile = profiles?.find(p => p.id === comment.created_by)
    const commenterName = commenterProfile
      ? `${commenterProfile.names ?? ''} ${commenterProfile.surname ?? ''}`.trim() || 'A neighbour'
      : 'A neighbour'

    const noun = isBlog ? 'post' : 'event'
    const title = parent.title || '(untitled)'
    const linkUrl = `${SITE_URL}${linkPath}${parentId}`
    const snippet = truncate(comment.body, 200)

    const copy: Record<Reason, { subject: string; action: string }> = {
      reply:  { subject: `${commenterName} replied to your comment — ${title}`, action: `replied to your comment on the ${noun} "${esc(title)}"` },
      thread: { subject: `New reply in your comment thread — ${title}`,         action: `replied in a comment thread you started on the ${noun} "${esc(title)}"` },
      owner:  { subject: `New comment on your ${noun} — ${title}`,              action: `commented on your ${parentLabel.toLowerCase()}` },
    }

    const items = []
    for (const [userId, reason] of reasonByUser) {
      const emails: string[] = profiles?.find(p => p.id === userId)?.emails || []
      for (const email of emails) {
        items.push({
          recipientEmail: email,
          category: 'comment' as const,
          subjectLine: copy[reason].subject,
          bodyHtml: buildCommentFragment({ commenterName, actionText: copy[reason].action, bodySnippet: snippet }),
          linkUrl,
        })
      }
    }
    if (items.length === 0) {
      console.log('No emails found for recipients, skipping notification')
      return new Response(JSON.stringify({ success: true, queued: 0, reason: 'no_recipient_email' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const { inserted } = await enqueueNotifications(supabaseAdmin, items)

    return new Response(JSON.stringify({ success: true, queued: inserted }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  } catch (error) {
    console.error('notify-comment error:', error.message)
    // Non-fatal from the caller's perspective — the comment was already saved.
    return new Response(JSON.stringify({ error: error.message }), {
      status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
})
