import { useState, useEffect, useCallback, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { supabase } from '@/lib/supabase'
import { deleteStoragePhoto } from '@/lib/storage'
import { useAuth } from '@/context/AuthContext'
import { useToast } from '@/components/ui/Toast'
import { useImageUpload } from '@/hooks/useImageUpload'
import { formatUserText } from '@/lib/richText'
import { groupThreads } from '@/lib/commentThreads'
import { FormattingToolbar } from '@/components/ui/FormattingToolbar'

// ─── Helpers ────────────────────────────────────────────────────────────────

// Fire-and-forget: let the event's original author know a comment was added.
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

// Fire-and-forget: let RCP know a new clubhouse reservation is waiting in
// their queue (pending_rcp). Only called when a reservation actually lands
// in that status — never blocks the resident's submission on an email hiccup.
const notifyClubhouseRcp = async (reservationId) => {
  try {
    await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/notify-clubhouse-rcp`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`,
          'apikey': import.meta.env.VITE_SUPABASE_ANON_KEY,
        },
        body: JSON.stringify({ reservationId }),
      }
    )
  } catch (e) {
    console.error('notify-clubhouse-rcp call failed:', e)
  }
}

// Fire-and-forget: called after a resident cancels their OWN clubhouse
// reservation (handleRemove, below) when a fee had already been collected
// on it — tells RCP a refund needs processing. Not called for a booking
// that was never paid; those just quietly drop out of RCP's queue. Also
// reused by ClubhouseReservationsPage.jsx when RCP cancels one instead —
// same function, it figures out the right audience from who cancelled it.
const notifyClubhouseCancellation = async (reservationId) => {
  try {
    await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/notify-clubhouse-cancellation`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`,
          'apikey': import.meta.env.VITE_SUPABASE_ANON_KEY,
        },
        body: JSON.stringify({ reservationId }),
      }
    )
  } catch (e) {
    console.error('notify-clubhouse-cancellation call failed:', e)
  }
}

function formatDate(dateStr) {
  if (!dateStr) return ''
  const d = new Date(dateStr + 'T00:00:00')
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
}

// For a real timestamptz column (refund_issued_at, terms_acknowledged_at,
// acknowledged_at, ...) — NOT a date-only column. formatDate()'s
// dateStr + 'T00:00:00' trick only works on a bare 'YYYY-MM-DD' value; fed
// a full UTC timestamp's date slice instead, it silently re-anchors that
// slice to local midnight, which can print the wrong calendar day (Keith,
// 2026-09-23 — the "refund mailed today" line was showing a date that
// hadn't actually happened yet locally, because the UTC date had already
// rolled over). This formats the actual instant, in the viewer's own
// timezone, so the calendar day matches what really happened.
function formatTimestampDate(isoString) {
  if (!isoString) return ''
  return new Date(isoString).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
}

function formatTime(timeStr) {
  if (!timeStr) return ''
  const [h, m] = timeStr.split(':')
  const hour = parseInt(h, 10)
  const ampm = hour >= 12 ? 'PM' : 'AM'
  const display = ((hour % 12) || 12) + ':' + m + ' ' + ampm
  return display
}

function monthLabel(year, month) {
  return new Date(year, month, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
}

function getDaysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate()
}

function getFirstDayOfMonth(year, month) {
  return new Date(year, month, 1).getDay()
}

function isToday(year, month, day) {
  const t = new Date()
  return t.getFullYear() === year && t.getMonth() === month && t.getDate() === day
}

function isFutureOrToday(dateStr) {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return new Date(dateStr + 'T00:00:00') >= today
}

// ─── Add/Edit Event Modal ────────────────────────────────────────────────────

function EventModal({ categories, editEvent, onClose, onSaved, profile, isCalendarAdmin, toast, user }) {
  // Clubhouse/side-room booking is open to every resident — every resident
  // already has 'calendar' access, which is what gates Add Event itself; the
  // 'clubhouse' app_access role is the RCP/committee reviewer flag, never a
  // resident permission (Reservations/REQUIREMENTS.md §2.13 explains why).
  // Until the board's Oct 1 cutover this was gated behind a short-lived
  // TEST_PHASE_TESTER_IDS allowlist so only RCP/committee/Keith's test
  // account could see the buttons during testing — removed here, 2026-10-02,
  // after Keith found two residents couldn't see the booking option at all
  // post-go-live: the allowlist had never actually been lifted at cutover.
  const canRequestClubhouse = true
  const today = new Date().toISOString().split('T')[0]

  // Filter categories based on profile tags — compute before form init
  const allowedCategories = categories.filter(cat => {
    if (!cat.required_tag) return true           // NULL = open to all
    if (isCalendarAdmin) return true             // admins see everything
    if (!profile?.tags?.length) return false     // no tags = no restricted categories
    return profile.tags.includes(cat.required_tag)
  })

  const [form, setForm] = useState({
    title: editEvent?.title || '',
    description: editEvent?.description || '',
    location: editEvent?.location || '',
    event_date: editEvent?.event_date || today,
    event_time: editEvent?.event_time?.slice(0, 5) || '',
    category_id: editEvent?.category_id || (allowedCategories[0]?.id ?? ''),
    external_url: editEvent?.external_url || '',
    event_end_time: '',
    wantsMainClubhouse: false,
    wantsSideRoom: false,
    extraTables: 0, // 2026-09-16: replaces the old wantsTablesChairs boolean —
    extraChairs: 0, // Keith wants a quantity, capped at 5 tables / 50 chairs,
                     // not just yes/no. wantsTablesChairs is now derived (see
                     // wantsTablesChairsResource below), not stored form state.
    privateAnswer: '', // 'yes' | 'no' | 'not_sure'
    guestCount: '', // required whenever Main Clubhouse or Side Room is wanted —
                     // signed Clubhouse Lease Agreement caps occupancy
    wantsLateEnd: false, // "I need to go past the vacate time" — RCP takes this
                          // to the Board offline, per the signed agreement
    termsAccepted: false, // resident's acknowledgment of the Clubhouse Lease
                           // Agreement / Rules & Regulations — stands in for
                           // their signature (Keith, 2026-09-16)
    insuranceConfirmed: false, // confirms liability insurance per the agreement;
                                // RCP separately collects actual proof
  })
  const [saving, setSaving] = useState(false)

  // Event photo (optional) — same upload/compress flow as a blog post photo.
  // Shown in the event detail view, as a thumbnail in List view and the Home
  // page's Upcoming Events, and in the daily digest email. Never on the grid.
  const existingPhotoUrl = editEvent?.photo_url ?? null
  const [photoFile, setPhotoFile] = useState(null)
  const [photoPreview, setPhotoPreview] = useState(existingPhotoUrl)
  const photoInputRef = useRef(null)
  const descriptionRef = useRef(null)
  const { error: photoError, uploadImage: uploadEventPhoto } = useImageUpload({
    bucket: 'calendar-events',
    maxDimension: 1200,
  })
  function clearPhoto() {
    if (photoPreview && photoPreview !== existingPhotoUrl) URL.revokeObjectURL(photoPreview)
    setPhotoFile(null)
    setPhotoPreview(null)
    if (photoInputRef.current) photoInputRef.current.value = ''
  }

  // Clubhouse reservation settings (fees, deposit, deadline, side-room
  // availability) — fetched for both a new booking and an editable existing
  // one, so the resident sees real prices before submitting either way.
  const [clubhouseSettings, setClubhouseSettings] = useState(null)
  useEffect(() => {
    supabase
      .from('community_settings')
      .select('clubhouse_main_fee, clubhouse_side_room_fee, clubhouse_tables_chairs_fee, clubhouse_security_deposit, clubhouse_payment_deadline_days, clubhouse_side_room_available, clubhouse_latest_vacate_time, clubhouse_additional_hour_fee, clubhouse_main_max_occupancy, clubhouse_side_room_max_occupancy')
      .eq('id', 1)
      .maybeSingle()
      .then(({ data }) => setClubhouseSettings(data || null))
  }, [])

  // If we're editing an existing event, find out whether it's linked to a
  // clubhouse reservation, and if so, in what state (Keith, 2026-09-05: a
  // resident should be able to change the end time / resources / private
  // answer on their own reservation — but only before RCP has accepted it
  // or a fee has been paid; see reservationEditable below and the matching
  // handleSubmit branch).
  const [existingReservation, setExistingReservation] = useState(null)
  const [reservationLoaded, setReservationLoaded] = useState(!editEvent)
  useEffect(() => {
    if (!editEvent) { setReservationLoaded(true); return }
    setReservationLoaded(false)
    supabase
      .from('clubhouse_reservations')
      .select('id, wants_main_clubhouse, wants_side_room, wants_tables_chairs, starts_at, ends_at, private_event_answer, status, check_received_at, actual_title, guest_count, extra_tables_requested, extra_chairs_requested, wants_late_end, escalation_outcome')
      .eq('calendar_event_id', editEvent.id)
      .maybeSingle()
      .then(({ data }) => {
        setExistingReservation(data || null)
        setReservationLoaded(true)
      })
  }, [editEvent])

  // Once the reservation loads, seed the fields calendar_events doesn't
  // carry (end time, which resources, the private answer) — event_date/
  // event_time are already seeded from editEvent above.
  useEffect(() => {
    if (!existingReservation) return
    // A masked booking's real title never lived in calendar_events.title
    // (that's the "Private Event — Name" placeholder everyone else sees) —
    // it's in actual_title instead, so pull the real one in for a masked
    // reservation specifically. A non-masked one already has its real
    // title seeded from editEvent above; leave it alone.
    // A 'no' answer the Social Committee later confirmed private is masked
    // too (its real title was captured into actual_title at resolution), and
    // is edited exactly like a private booking — see confirmedPrivateByCommittee
    // below (2.30).
    const committeeConfirmedPrivate = existingReservation.escalation_outcome === 'confirmed_private'
    const wasMasked = committeeConfirmedPrivate || existingReservation.private_event_answer === 'yes' || existingReservation.private_event_answer === 'not_sure'
    setForm(f => ({
      ...f,
      wantsMainClubhouse: existingReservation.wants_main_clubhouse,
      wantsSideRoom: existingReservation.wants_side_room,
      extraTables: existingReservation.extra_tables_requested ?? 0,
      extraChairs: existingReservation.extra_chairs_requested ?? 0,
      event_end_time: existingReservation.ends_at.slice(11, 16),
      privateAnswer: committeeConfirmedPrivate ? 'yes' : existingReservation.private_event_answer,
      guestCount: existingReservation.guest_count != null ? String(existingReservation.guest_count) : '',
      wantsLateEnd: existingReservation.wants_late_end || false,
      ...(wasMasked ? { title: existingReservation.actual_title || '' } : {}),
    }))
  }, [existingReservation])

  // Editable only before RCP has accepted it (still pending_rcp) or before a
  // fee's been paid (check_received_at null) — matches the resident/RCP
  // cancellation split already in place (Reservations/REQUIREMENTS.md §2.9):
  // once money's changed hands, this modal won't touch the reservation
  // record; cancelling (which starts a refund) and rebooking is the path.
  //
  // 2.30 (Keith, 2026-10-02): also locked while the Social Committee is
  // reviewing it (status 'escalated') — an edit used to reset it to
  // 'confirmed' and silently drop the review. Once the committee has
  // confirmed it private, it's editable again but treated as private: the
  // private answer is locked, masking and fees follow the private rules,
  // and the escalation record is never cleared by an edit.
  const underCommitteeReview = existingReservation?.status === 'escalated'
  const confirmedPrivateByCommittee = existingReservation?.escalation_outcome === 'confirmed_private'
  const reservationEditable = !!existingReservation && existingReservation.status !== 'cancelled' && !existingReservation.check_received_at && !underCommitteeReview
  const isClubhouseReservationEdit = !!editEvent && !!existingReservation

  // Once a resource has actually been saved against this event (whether
  // from an existing reservation, or one created through this same edit
  // modal moments ago), it can't be un-selected here — only cancelling the
  // whole reservation and creating a fresh booking removes it, so RCP's
  // record always matches an actual submission/cancellation, never a quiet
  // edit. Doesn't block ADDING a resource that isn't locked yet — see the
  // Day One fix, 2026-10-01: a resident typed "Clubhouse" into the free-text
  // Location box instead of clicking the button, so no reservation existed
  // at all; editing that event needs to be able to retroactively add one.
  const lockedMainClubhouse = !!existingReservation?.wants_main_clubhouse
  const lockedSideRoom = !!existingReservation?.wants_side_room

  const wantsTablesChairsResource = (Number(form.extraTables) || 0) > 0 || (Number(form.extraChairs) || 0) > 0
  const wantsAnyClubhouseResource = form.wantsMainClubhouse || form.wantsSideRoom || wantsTablesChairsResource
  const wantsClubhouseRoom = form.wantsMainClubhouse || form.wantsSideRoom
  // Render-only mirror of the extraHours calc in handleSubmit, so the fee
  // breakdown below can show the additional-hour line before submission.
  const reservationMinutesForDisplay = form.event_time && form.event_end_time
    ? (() => {
        const [sh, sm] = form.event_time.split(':').map(Number)
        const [eh, em] = form.event_end_time.split(':').map(Number)
        return (eh * 60 + em) - (sh * 60 + sm)
      })()
    : 0
  const extraHoursForDisplay = Math.ceil(Math.max(0, reservationMinutesForDisplay - 360) / 60)

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))

  // If categories load after modal opens, set default once available
  useEffect(() => {
    if (!editEvent && !form.category_id && allowedCategories.length > 0) {
      set('category_id', allowedCategories[0].id)
    }
  }, [allowedCategories.length])

  async function handleSubmit() {
    // Hoisted out of the validation block below so the payload-construction
    // code further down (both the edit-update and new-insert paths) can
    // read the same values the validation already checked.
    let extraTables = 0, extraChairs = 0, extraHours = 0
    if (editEvent && !reservationLoaded) return toast.error('Still loading — please try again in a moment')
    if (isClubhouseReservationEdit && reservationEditable && !wantsAnyClubhouseResource) {
      return toast.error('A clubhouse reservation needs at least one space selected — cancel the reservation instead if you no longer need it.')
    }
    if (!wantsAnyClubhouseResource && !form.title.trim()) return toast.error('Please enter a title')
    if (!form.event_date) return toast.error('Please select a date')
    if (!form.category_id) return toast.error('Please select a category')

    // Validate URL if provided
    if (form.external_url.trim()) {
      try {
        const url = form.external_url.trim()
        const withProtocol = url.startsWith('http') ? url : 'https://' + url
        new URL(withProtocol)
      } catch {
        return toast.error('Please enter a valid URL')
      }
    }

    // ── Clubhouse reservation validation (new events only) ──────────────────
    if (wantsAnyClubhouseResource) {
      if (!form.privateAnswer) return toast.error('Please answer whether this is a private event')
      if (!form.event_time || !form.event_end_time) return toast.error('Please enter a start and end time for the reservation')
      if (form.event_end_time <= form.event_time) return toast.error('End time must be after the start time')
      // Board policy (Keith, 2026-09-05, found while testing Scenario 1): every
      // clubhouse reservation must end by 10:00 PM; a PRIVATE (or not-sure) one
      // additionally can't run longer than 6 hours — a non-private/baseline
      // booking has no duration cap. Time values here are plain 'HH:MM' (24-hour)
      // strings from <input type="time">, always same-day, so string comparison
      // against '22:00' is safe. 'yes'/'not_sure' is the same private-or-unsure
      // bucket used everywhere else in this file (masking, RCP notification).
      // Vacate time and the 6-hour-included / pay-for-extra-hours model both
      // replace the old hardcoded 10:00 PM / hard 6-hour-block rule, 2026-09-16,
      // to match the signed Clubhouse Lease Agreement (Reservations/REQUIREMENTS.md).
      // The vacate time is board-editable; going past it needs the "stay later"
      // checkbox (RCP takes it to the Board offline — see wantsLateEnd below).
      // There's no separate "never past midnight" check: a same-day <input
      // type="time"> already tops out at 23:59, so it can't represent going
      // past midnight at all.
      const vacateTime = clubhouseSettings?.clubhouse_latest_vacate_time?.slice(0, 5) || '23:00'
      if (form.event_end_time > vacateTime && !form.wantsLateEnd) {
        return toast.error(`Please check the box below if you need to stay past ${formatTime(vacateTime)} — RCP will check with the Board`)
      }
      const [startH, startM] = form.event_time.split(':').map(Number)
      const [endH, endM] = form.event_end_time.split(':').map(Number)
      const reservationMinutes = (endH * 60 + endM) - (startH * 60 + startM)
      extraHours = Math.ceil(Math.max(0, reservationMinutes - 360) / 60)
      if (extraHours > 0 && clubhouseSettings?.clubhouse_additional_hour_fee == null) {
        return toast.error('This reservation runs longer than the included 6 hours, and the additional-hour fee hasn\'t been set yet — contact an administrator')
      }
      if (form.wantsSideRoom && !clubhouseSettings?.clubhouse_side_room_available) return toast.error('The Side Room is not yet available to book')
      extraTables = Math.max(0, Math.min(5, Number(form.extraTables) || 0))
      extraChairs = Math.max(0, Math.min(50, Number(form.extraChairs) || 0))
      if (wantsTablesChairsResource && clubhouseSettings?.clubhouse_tables_chairs_fee == null) return toast.error('Extra Tables & Chairs pricing has not been set yet — contact an administrator')
      if (wantsClubhouseRoom) {
        if (!form.guestCount || Number(form.guestCount) <= 0) return toast.error('Please enter the expected number of guests')
        const applicableMaxes = [
          form.wantsMainClubhouse ? clubhouseSettings?.clubhouse_main_max_occupancy : null,
          form.wantsSideRoom ? clubhouseSettings?.clubhouse_side_room_max_occupancy : null,
        ].filter(v => v != null)
        const applicableMax = applicableMaxes.length ? Math.min(...applicableMaxes) : null
        if (applicableMax != null && Number(form.guestCount) > applicableMax) {
          return toast.error(`Maximum occupancy for the space(s) selected is ${applicableMax} guests`)
        }
      }
      // Not asked when the reservation itself is locked (paid, or under
      // committee review) — those checkboxes are disabled and only the
      // event's own text can be saved, so requiring them would block that.
      const reservationLocked = isClubhouseReservationEdit && !reservationEditable
      if (!reservationLocked && (form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure') && (!form.termsAccepted || !form.insuranceConfirmed)) {
        return toast.error('Please acknowledge the Clubhouse Lease Agreement and confirm liability insurance below')
      }
    }

    const displayName = `${profile?.names || ''} ${profile?.surname || ''}`.trim() || 'A resident'
    const isMasked = wantsAnyClubhouseResource && (form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure')

    setSaving(true)

    // Resolve photo_url. A masked private/not-sure clubhouse booking never
    // carries a photo — same reason its description is never stored.
    let photo_url = null
    if (!isMasked) {
      if (photoFile) {
        photo_url = await uploadEventPhoto(photoFile)
        if (!photo_url) { setSaving(false); toast.error('Photo upload failed'); return }
      } else if (photoPreview && photoPreview === existingPhotoUrl) {
        photo_url = existingPhotoUrl // unchanged
      }
    }

    // After a successful edit, remove a replaced/removed photo from storage —
    // unless another event still uses it ("Repeat" copies the same photo_url
    // onto the next occurrence, so a photo can be shared).
    const cleanupOldPhoto = async () => {
      if (!existingPhotoUrl || existingPhotoUrl === photo_url) return
      const { count, error: countError } = await supabase
        .from('calendar_events')
        .select('id', { count: 'exact', head: true })
        .eq('photo_url', existingPhotoUrl)
      if (!countError && count === 0) deleteStoragePhoto(existingPhotoUrl, 'calendar-events')
    }
    // A brand-new photo uploaded for a save that then failed is orphaned.
    const discardNewPhoto = () => {
      if (photoFile && photo_url) deleteStoragePhoto(photo_url, 'calendar-events')
    }

    const resourceLabel = [
      form.wantsMainClubhouse && 'Main Clubhouse',
      form.wantsSideRoom && 'Side Room',
    ].filter(Boolean).join(' + ')

    const payload = {
      title: isMasked ? `Private Event — ${displayName}` : (wantsAnyClubhouseResource ? form.title.trim() || resourceLabel : form.title.trim()),
      description: isMasked ? '' : form.description.trim(), // never store free text for a masked private booking
      location: wantsAnyClubhouseResource ? resourceLabel : form.location.trim(),
      event_date: form.event_date,
      event_time: form.event_time || null,
      category_id: parseInt(form.category_id),
      external_url: form.external_url.trim()
        ? (form.external_url.startsWith('http') ? form.external_url.trim() : 'https://' + form.external_url.trim())
        : null,
      photo_url,
    }

    if (editEvent) {
      if (isClubhouseReservationEdit && reservationEditable) {
        // A materially changed reservation (time/resources/private answer)
        // starts over — same status/fee logic a brand-new submission would
        // get, and any prior RCP acknowledgement or committee escalation is
        // cleared, since it was based on facts that no longer hold (Keith,
        // 2026-09-05). Reuses `isMasked` for "private or not sure", same
        // condition the new-booking path calls isPrivateOrUnsure.
        const { error: reservationError } = await supabase
          .from('clubhouse_reservations')
          .update({
            wants_main_clubhouse: form.wantsMainClubhouse,
            wants_side_room: form.wantsSideRoom,
            wants_tables_chairs: wantsTablesChairsResource,
            extra_tables_requested: extraTables,
            extra_chairs_requested: extraChairs,
            starts_at: `${form.event_date}T${form.event_time}:00`,
            ends_at: `${form.event_date}T${form.event_end_time}:00`,
            // A committee-confirmed-private booking keeps the resident's
            // original answer as the historical record; escalation_outcome
            // is what marks it private (2.19/2.30).
            private_event_answer: confirmedPrivateByCommittee ? existingReservation.private_event_answer : form.privateAnswer,
            guest_count: wantsClubhouseRoom ? Number(form.guestCount) : null,
            wants_late_end: form.wantsLateEnd,
            status: isMasked ? 'pending_rcp' : 'confirmed',
            actual_title: isMasked ? (form.title.trim() || null) : null,
            fee_main: isMasked && form.wantsMainClubhouse ? clubhouseSettings?.clubhouse_main_fee : null,
            fee_side_room: isMasked && form.wantsSideRoom ? clubhouseSettings?.clubhouse_side_room_fee : null,
            fee_tables_chairs: isMasked && wantsTablesChairsResource ? clubhouseSettings?.clubhouse_tables_chairs_fee : null,
            fee_additional_hours: isMasked && extraHours > 0 ? extraHours * Number(clubhouseSettings?.clubhouse_additional_hour_fee) : null,
            deposit_amount: isMasked ? clubhouseSettings?.clubhouse_security_deposit : null,
            payment_deadline_days_snapshot: isMasked ? clubhouseSettings?.clubhouse_payment_deadline_days : null,
            // Materially changing an already-acknowledged reservation starts the
            // agreement over too — a fresh acknowledgment is required (enforced
            // above in validation) and re-timestamped here, same reasoning as
            // clearing acknowledged_at/escalated_at/etc. below.
            liability_insurance_confirmed: isMasked ? form.insuranceConfirmed : false,
            terms_acknowledged_at: isMasked ? new Date().toISOString() : null,
            acknowledged_at: null, acknowledged_by: null,
            // Escalation fields deliberately NOT cleared (2.30): the
            // committee's decision and who made it stay on the record
            // through any edit, so an edit can't undo it.
            late_notice_sent_at: null,
          })
          .eq('id', existingReservation.id)

        if (reservationError) {
          setSaving(false)
          if (reservationError.message?.includes('no_double_book')) {
            toast.error('That time was just booked by someone else for this space — please pick another time.')
          } else {
            console.error('Failed to update clubhouse reservation', reservationError)
            toast.error('Failed to save changes')
          }
          return
        }

        const { error: eventUpdateError } = await supabase.from('calendar_events').update({ ...payload, edited_at: new Date().toISOString() }).eq('id', editEvent.id)
        setSaving(false)
        if (eventUpdateError) { discardNewPhoto(); toast.error('Failed to save event'); return }
        cleanupOldPhoto()
        if (isMasked) notifyClubhouseRcp(existingReservation.id) // fresh review, same as a brand-new submission
        toast.success(isMasked ? 'Reservation updated — awaiting RCP review' : 'Reservation updated and confirmed!')
        onSaved()
        onClose()
        return
      }

      // A plain event (no reservation ever existed) just had a Main
      // Clubhouse/Side Room resource added via edit — Day One, 2026-10-01:
      // the Social Committee typed "Clubhouse" into the free-text Location
      // box instead of clicking the button, so this event had no reservation
      // at all. Mirrors the brand-new-reservation path further below:
      // update the plain calendar_events row first, then insert the linked
      // clubhouse_reservations row. Once that insert succeeds, the resource
      // becomes locked (see lockedMainClubhouse/lockedSideRoom) — it can
      // only be removed by cancelling the reservation and starting over.
      if (!isClubhouseReservationEdit && wantsAnyClubhouseResource) {
        const { error: eventUpdateError } = await supabase.from('calendar_events').update({ ...payload, edited_at: new Date().toISOString() }).eq('id', editEvent.id)
        if (eventUpdateError) {
          setSaving(false); discardNewPhoto(); toast.error('Failed to save event'); return
        }

        const isPrivateOrUnsure = form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure'
        const reservationPayload = {
          calendar_event_id: editEvent.id,
          reserved_by: user.id,
          wants_main_clubhouse: form.wantsMainClubhouse,
          wants_side_room: form.wantsSideRoom,
          wants_tables_chairs: wantsTablesChairsResource,
          extra_tables_requested: extraTables,
          extra_chairs_requested: extraChairs,
          starts_at: `${form.event_date}T${form.event_time}:00`,
          ends_at: `${form.event_date}T${form.event_end_time}:00`,
          private_event_answer: form.privateAnswer,
          guest_count: wantsClubhouseRoom ? Number(form.guestCount) : null,
          wants_late_end: form.wantsLateEnd,
          status: isPrivateOrUnsure ? 'pending_rcp' : 'confirmed',
          actual_title: isPrivateOrUnsure ? (form.title.trim() || null) : null,
          ...(isPrivateOrUnsure ? {
            fee_main: form.wantsMainClubhouse ? clubhouseSettings.clubhouse_main_fee : null,
            fee_side_room: form.wantsSideRoom ? clubhouseSettings.clubhouse_side_room_fee : null,
            fee_tables_chairs: wantsTablesChairsResource ? clubhouseSettings.clubhouse_tables_chairs_fee : null,
            fee_additional_hours: extraHours > 0 ? extraHours * Number(clubhouseSettings.clubhouse_additional_hour_fee) : null,
            deposit_amount: clubhouseSettings.clubhouse_security_deposit,
            payment_deadline_days_snapshot: clubhouseSettings.clubhouse_payment_deadline_days,
            liability_insurance_confirmed: form.insuranceConfirmed,
            terms_acknowledged_at: new Date().toISOString(),
          } : {}),
        }

        const { data: newReservation, error: reservationError } = await supabase
          .from('clubhouse_reservations')
          .insert(reservationPayload)
          .select('id')
          .single()

        setSaving(false)
        if (reservationError) {
          cleanupOldPhoto()
          if (reservationError.message?.includes('no_double_book')) {
            toast.error('That time was just booked by someone else for this space — please pick another time.')
          } else {
            console.error('Failed to create clubhouse reservation', reservationError)
            toast.error('Event saved, but the clubhouse reservation could not be created — please try adding it again')
          }
          onSaved()
          onClose()
          return
        }

        cleanupOldPhoto()
        if (isPrivateOrUnsure && newReservation?.id) notifyClubhouseRcp(newReservation.id)
        toast.success(isPrivateOrUnsure ? 'Reservation submitted — awaiting RCP review' : 'Reservation confirmed!')
        onSaved()
        onClose()
        return
      }

      // Plain event edit, or a clubhouse reservation that's already paid or
      // cancelled — never touches the reservation's workflow fields. The
      // resident's own reference title (actual_title) is the one exception:
      // it's never shown to anyone but the owner/RCP and carries no workflow
      // weight, so it can still be changed regardless of payment status.
      if (isClubhouseReservationEdit && isMasked) {
        await supabase.from('clubhouse_reservations').update({ actual_title: form.title.trim() || null }).eq('id', existingReservation.id)
      }
      const { error } = await supabase.from('calendar_events').update({ ...payload, edited_at: new Date().toISOString() }).eq('id', editEvent.id)
      setSaving(false)
      if (error) { discardNewPhoto(); toast.error('Failed to save event'); return }
      cleanupOldPhoto()
      toast.success('Event updated')
      onSaved()
      onClose()
      return
    }

    // ── New event, not a clubhouse reservation: unchanged behavior ──────────
    if (!wantsAnyClubhouseResource) {
      const { error } = await supabase.from('calendar_events').insert({ ...payload, created_by: user.id })
      setSaving(false)
      if (error) { discardNewPhoto(); toast.error('Failed to save event'); return }
      toast.success('Event added!')
      onSaved()
      onClose()
      return
    }

    // ── New clubhouse reservation: create the calendar event, then the
    // linked reservation row. If the reservation insert fails (e.g. the slot
    // was just booked by someone else), delete the calendar event we just
    // created so we don't leave an orphaned entry on the shared calendar. ──
    const { data: newEvent, error: eventError } = await supabase
      .from('calendar_events')
      .insert({ ...payload, created_by: user.id })
      .select('id')
      .single()

    if (eventError) {
      setSaving(false)
      discardNewPhoto()
      toast.error('Failed to save event')
      return
    }

    const isPrivateOrUnsure = form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure'
    const reservationPayload = {
      calendar_event_id: newEvent.id,
      reserved_by: user.id,
      wants_main_clubhouse: form.wantsMainClubhouse,
      wants_side_room: form.wantsSideRoom,
      wants_tables_chairs: wantsTablesChairsResource,
      extra_tables_requested: extraTables,
      extra_chairs_requested: extraChairs,
      starts_at: `${form.event_date}T${form.event_time}:00`,
      ends_at: `${form.event_date}T${form.event_end_time}:00`,
      private_event_answer: form.privateAnswer,
      guest_count: wantsClubhouseRoom ? Number(form.guestCount) : null,
      wants_late_end: form.wantsLateEnd,
      status: isPrivateOrUnsure ? 'pending_rcp' : 'confirmed',
      actual_title: isPrivateOrUnsure ? (form.title.trim() || null) : null,
      ...(isPrivateOrUnsure ? {
        fee_main: form.wantsMainClubhouse ? clubhouseSettings.clubhouse_main_fee : null,
        fee_side_room: form.wantsSideRoom ? clubhouseSettings.clubhouse_side_room_fee : null,
        fee_tables_chairs: wantsTablesChairsResource ? clubhouseSettings.clubhouse_tables_chairs_fee : null,
        fee_additional_hours: extraHours > 0 ? extraHours * Number(clubhouseSettings.clubhouse_additional_hour_fee) : null,
        deposit_amount: clubhouseSettings.clubhouse_security_deposit,
        payment_deadline_days_snapshot: clubhouseSettings.clubhouse_payment_deadline_days,
        liability_insurance_confirmed: form.insuranceConfirmed,
        terms_acknowledged_at: new Date().toISOString(),
      } : {}),
    }

    const { data: newReservation, error: reservationError } = await supabase
      .from('clubhouse_reservations')
      .insert(reservationPayload)
      .select('id')
      .single()

    if (reservationError) {
      // Roll back the orphaned event. Bug found by Keith testing Scenario 7
      // (2026-09-05): this used to be a hard DELETE with its result never
      // checked — if RLS didn't allow a resident to hard-delete a
      // calendar_events row (likely, since every other removal in this app
      // goes through the same soft-delete flag instead), it failed silently,
      // leaving the rejected attempt's calendar entry fully visible — which
      // looked exactly like a second real booking at the same time, even
      // though the actual clubhouse_reservations row was correctly never
      // created. Same removed=true pattern as every other removal here.
      const { error: rollbackError } = await supabase.from('calendar_events').update({ removed: true }).eq('id', newEvent.id)
      if (rollbackError) console.error('Failed to roll back orphaned calendar event', rollbackError)
      setSaving(false)
      if (reservationError.message?.includes('no_double_book')) {
        toast.error('That time was just booked by someone else for this space — please pick another time.')
      } else {
        console.error('Failed to create clubhouse reservation', reservationError)
        toast.error('Failed to create the reservation')
      }
      return
    }

    if (isPrivateOrUnsure && newReservation?.id) notifyClubhouseRcp(newReservation.id)

    setSaving(false)
    toast.success(isPrivateOrUnsure ? 'Reservation submitted — awaiting RCP review' : 'Reservation confirmed!')
    onSaved()
    onClose()
  }

  return (
    <div className="fixed inset-0 z-[1500] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="p-6">
          <h2 className="font-display text-xl text-brand-800 mb-5">
            {editEvent ? 'Edit Event' : 'Add Event'}
          </h2>

          <div className="space-y-4">
            {/* Title */}
            {wantsAnyClubhouseResource && (form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure') ? (
              <div>
                <div className="bg-brand-50 border border-brand-100 rounded-lg px-3 py-2 text-sm text-brand-600 mb-2">
                  Everyone else sees this on the shared calendar as <strong>&quot;Private Event&quot;</strong> plus your name. The title below is just for you and RCP — it&apos;s never shown anywhere else.
                </div>
                <label className="block text-sm font-medium text-brand-700 mb-1">Your title <span className="text-brand-400">(optional — just for you and RCP)</span></label>
                <input
                  className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400"
                  value={form.title}
                  onChange={e => set('title', e.target.value)}
                  placeholder={'e.g. "Test scenario 1" or "Mom\'s 70th"'}
                  maxLength={100}
                />
              </div>
            ) : (
              <div>
                <label className="block text-sm font-medium text-brand-700 mb-1">Title {wantsAnyClubhouseResource ? <span className="text-brand-400">(optional)</span> : '*'}</label>
                <input
                  className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400"
                  value={form.title}
                  onChange={e => set('title', e.target.value)}
                  placeholder="Event title"
                  maxLength={100}
                />
              </div>
            )}

            {/* Category */}
            <div>
              <label className="block text-sm font-medium text-brand-700 mb-1">Category *</label>
              <select
                className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400"
                value={form.category_id}
                onChange={e => set('category_id', e.target.value)}
              >
                {allowedCategories.map(cat => (
                  <option key={cat.id} value={cat.id}>{cat.name}</option>
                ))}
              </select>
            </div>

            {/* Date + Time */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium text-brand-700 mb-1">Date *</label>
                <input
                  type="date"
                  disabled={isClubhouseReservationEdit && !reservationEditable}
                  className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400 disabled:bg-brand-50 disabled:text-brand-400"
                  value={form.event_date}
                  onChange={e => set('event_date', e.target.value)}
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-brand-700 mb-1">
                  {wantsAnyClubhouseResource ? 'Start time *' : <>Time <span className="text-brand-400">(optional)</span></>}
                </label>
                <input
                  type="time"
                  disabled={isClubhouseReservationEdit && !reservationEditable}
                  className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400 disabled:bg-brand-50 disabled:text-brand-400"
                  value={form.event_time}
                  onChange={e => set('event_time', e.target.value)}
                />
              </div>
            </div>
            {isClubhouseReservationEdit && !reservationEditable && (
              <div className="bg-brand-50 border border-brand-200 rounded-lg p-3 text-sm text-brand-700">
                <p className="font-medium mb-1">{underCommitteeReview ? '🔒 This reservation can\'t be changed right now.' : '🔒 This reservation can no longer be changed here.'}</p>
                <p>
                  {existingReservation.status === 'cancelled'
                    ? 'This reservation has been cancelled.'
                    : underCommitteeReview
                    ? 'This booking is under review by the Social Committee. You can edit it once they have decided — you will be emailed the outcome.'
                    : 'Payment has already been received. To change the date, time, resources, or privacy answer now, cancel this reservation first (which starts a refund), then create a new booking.'}
                </p>
              </div>
            )}
            {wantsAnyClubhouseResource && (
              <div>
                <label className="block text-sm font-medium text-brand-700 mb-1">End time *</label>
                <input
                  type="time"
                  disabled={isClubhouseReservationEdit && !reservationEditable}
                  className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400 disabled:bg-brand-50 disabled:text-brand-400"
                  value={form.event_end_time}
                  onChange={e => set('event_end_time', e.target.value)}
                />
                <p className="text-xs text-brand-400 mt-1">
                  Included: 6 hours. Vacate by {formatTime(clubhouseSettings?.clubhouse_latest_vacate_time?.slice(0, 5) || '23:00')} unless you check the box below.
                </p>
                <label className="flex items-start gap-2 text-xs text-brand-600 mt-2">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={form.wantsLateEnd}
                    disabled={isClubhouseReservationEdit && !reservationEditable}
                    onChange={e => set('wantsLateEnd', e.target.checked)}
                  />
                  I need to stay later than that — RCP will check with the Board (advance written approval is required, and the Clubhouse can never be used past midnight).
                </label>
              </div>
            )}

            {/* Location */}
            <div>
              <label className="block text-sm font-medium text-brand-700 mb-1">Location <span className="text-brand-400">(optional)</span></label>
              {(isClubhouseReservationEdit ? reservationEditable : canRequestClubhouse) && (
                <div className="flex gap-2 mb-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (lockedMainClubhouse) {
                        return toast.error('The Main Clubhouse can\'t be removed from an existing booking here — cancel this reservation and create a new event instead, so the booking record with RCP stays accurate.')
                      }
                      set('wantsMainClubhouse', !form.wantsMainClubhouse)
                    }}
                    title={lockedMainClubhouse ? 'Already booked — cancel the reservation to remove it' : ''}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                      form.wantsMainClubhouse ? 'bg-brand-700 text-white border-brand-700' : 'border-brand-200 text-brand-600 hover:bg-brand-50'
                    } ${lockedMainClubhouse ? 'cursor-not-allowed' : ''}`}
                  >
                    {lockedMainClubhouse ? '🔒 ' : '🏛️ '}Main Clubhouse
                  </button>
                  <button
                    type="button"
                    disabled={!lockedSideRoom && !clubhouseSettings?.clubhouse_side_room_available}
                    onClick={() => {
                      if (lockedSideRoom) {
                        return toast.error('The Side Room can\'t be removed from an existing booking here — cancel this reservation and create a new event instead, so the booking record with RCP stays accurate.')
                      }
                      set('wantsSideRoom', !form.wantsSideRoom)
                    }}
                    title={lockedSideRoom ? 'Already booked — cancel the reservation to remove it' : (clubhouseSettings?.clubhouse_side_room_available ? '' : 'Coming soon — not yet available to book')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                      form.wantsSideRoom ? 'bg-brand-700 text-white border-brand-700' : 'border-brand-200 text-brand-600 hover:bg-brand-50'
                    } ${lockedSideRoom ? 'cursor-not-allowed' : ''} ${!lockedSideRoom && !clubhouseSettings?.clubhouse_side_room_available ? 'opacity-40 cursor-not-allowed' : ''}`}
                  >
                    {lockedSideRoom ? '🔒 ' : '🚪 '}Side Room{!lockedSideRoom && !clubhouseSettings?.clubhouse_side_room_available ? ' (coming soon)' : ''}
                  </button>
                </div>
              )}
              {!wantsAnyClubhouseResource && (
                <input
                  className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400"
                  value={form.location}
                  onChange={e => set('location', e.target.value)}
                  placeholder="e.g. Pool deck, off-site…"
                  maxLength={100}
                />
              )}
              {!wantsAnyClubhouseResource && form.location.trim() && (
                <p className="text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mt-2">
                  ⚠️ Typing a location here is for information only — it doesn&apos;t book or reserve anything. To book the Clubhouse or Side Room, use the Main Clubhouse / Side Room buttons above. To book a Pickleball court, use the Pickleball app. The portal doesn&apos;t handle bookings for any other venue.
                </p>
              )}
            </div>

            {/* Clubhouse reservation panel — only for a NEW event with a resource selected */}
            {wantsAnyClubhouseResource && (
              <div className="bg-brand-50 border border-brand-100 rounded-xl p-4 space-y-3">
                {wantsClubhouseRoom && (
                  <div>
                    <label className="block text-sm font-medium text-brand-700 mb-1">Expected number of guests *</label>
                    <input
                      type="number"
                      min="1"
                      className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400"
                      value={form.guestCount}
                      disabled={isClubhouseReservationEdit && !reservationEditable}
                      onChange={e => set('guestCount', e.target.value)}
                    />
                    <p className="text-xs text-brand-400 mt-1">
                      Max occupancy: {[
                        form.wantsMainClubhouse && clubhouseSettings?.clubhouse_main_max_occupancy != null ? `Main Clubhouse ${clubhouseSettings.clubhouse_main_max_occupancy}` : null,
                        form.wantsSideRoom ? (clubhouseSettings?.clubhouse_side_room_max_occupancy != null ? `Side Room ${clubhouseSettings.clubhouse_side_room_max_occupancy}` : 'Side Room (not yet set)') : null,
                      ].filter(Boolean).join(' · ') || 'not yet set'}
                    </p>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-brand-700 mb-1">Extra tables <span className="text-brand-400">(max 5)</span></label>
                    <input
                      type="number"
                      min="0"
                      max="5"
                      className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400"
                      value={form.extraTables}
                      disabled={clubhouseSettings?.clubhouse_tables_chairs_fee == null || (isClubhouseReservationEdit && !reservationEditable)}
                      onChange={e => set('extraTables', e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-brand-700 mb-1">Extra chairs <span className="text-brand-400">(max 50)</span></label>
                    <input
                      type="number"
                      min="0"
                      max="50"
                      className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400"
                      value={form.extraChairs}
                      disabled={clubhouseSettings?.clubhouse_tables_chairs_fee == null || (isClubhouseReservationEdit && !reservationEditable)}
                      onChange={e => set('extraChairs', e.target.value)}
                    />
                  </div>
                </div>
                {clubhouseSettings?.clubhouse_tables_chairs_fee == null && (
                  <p className="text-brand-400 text-xs">Tables &amp; chairs pricing not yet set</p>
                )}

                <div>
                  <label className="block text-sm font-medium text-brand-700 mb-1">Is this a private event? *</label>
                  <div className="flex gap-4 text-sm text-brand-700">
                    {[['yes', 'Yes'], ['no', 'No'], ['not_sure', 'Not sure']].map(([val, label]) => (
                      <label key={val} className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="radio"
                          name="privateAnswer"
                          checked={form.privateAnswer === val}
                          disabled={(isClubhouseReservationEdit && !reservationEditable) || confirmedPrivateByCommittee}
                          onChange={() => set('privateAnswer', val)}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  {confirmedPrivateByCommittee && (
                    <p className="text-xs text-purple-700 mt-1">The Social Committee has confirmed this is a private event, so this answer can&apos;t be changed.</p>
                  )}
                  {(form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure') && (
                    <p className="text-xs text-brand-500 mt-1">This goes to RCP for review, and a fee/deposit applies. Once approved, you&apos;ll get a message with the payment details — it&apos;s not confirmed until payment is received.</p>
                  )}
                  {form.privateAnswer === 'no' && wantsTablesChairsResource && (
                    <p className="text-xs text-brand-500 mt-1">No charge for extra tables &amp; chairs at a community (non-private) event. RCP and the Social Committee are notified automatically so setup can be arranged.</p>
                  )}
                </div>

                {clubhouseSettings && (form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure') && (
                  <div className="text-xs text-brand-600 bg-white rounded-lg border border-brand-100 px-3 py-2 space-y-0.5">
                    {form.wantsMainClubhouse && <div>Main Clubhouse: ${Number(clubhouseSettings.clubhouse_main_fee).toFixed(2)}</div>}
                    {form.wantsSideRoom && clubhouseSettings.clubhouse_side_room_fee != null && <div>Side Room: ${Number(clubhouseSettings.clubhouse_side_room_fee).toFixed(2)}</div>}
                    {wantsTablesChairsResource && clubhouseSettings.clubhouse_tables_chairs_fee != null && <div>Extra Tables &amp; Chairs: ${Number(clubhouseSettings.clubhouse_tables_chairs_fee).toFixed(2)}</div>}
                    {extraHoursForDisplay > 0 && clubhouseSettings.clubhouse_additional_hour_fee != null && (
                      <div>Additional hours ({extraHoursForDisplay} × ${Number(clubhouseSettings.clubhouse_additional_hour_fee).toFixed(2)}): ${(extraHoursForDisplay * Number(clubhouseSettings.clubhouse_additional_hour_fee)).toFixed(2)}</div>
                    )}
                    <div>Security deposit: ${Number(clubhouseSettings.clubhouse_security_deposit).toFixed(2)}</div>
                    <div className="font-semibold pt-1 border-t border-brand-100 mt-1">
                      Total due: ${(
                        (form.wantsMainClubhouse ? Number(clubhouseSettings.clubhouse_main_fee) : 0) +
                        (form.wantsSideRoom && clubhouseSettings.clubhouse_side_room_fee != null ? Number(clubhouseSettings.clubhouse_side_room_fee) : 0) +
                        (wantsTablesChairsResource && clubhouseSettings.clubhouse_tables_chairs_fee != null ? Number(clubhouseSettings.clubhouse_tables_chairs_fee) : 0) +
                        (extraHoursForDisplay > 0 && clubhouseSettings.clubhouse_additional_hour_fee != null ? extraHoursForDisplay * Number(clubhouseSettings.clubhouse_additional_hour_fee) : 0) +
                        Number(clubhouseSettings.clubhouse_security_deposit)
                      ).toFixed(2)}
                    </div>
                    <p className="text-brand-400 pt-1">The security deposit also covers cleaning if the space isn&apos;t left as required.</p>
                  </div>
                )}

                {(form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure') && (
                  <div className="space-y-2 pt-1">
                    <label className="flex items-start gap-2 text-xs text-brand-700">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={form.termsAccepted}
                        disabled={isClubhouseReservationEdit && !reservationEditable}
                        onChange={e => set('termsAccepted', e.target.checked)}
                      />
                      I have read and agree to the Vintage at Hamilton{' '}
                      <a href="/clubhouse-rules" target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()} className="underline text-brand-700 hover:text-brand-900">
                        Clubhouse Rules &amp; Regulations
                      </a>. Submitting this request, and RCP&apos;s acknowledgment of it, together serve as the signed Clubhouse Lease Agreement, with a full record of this booking&apos;s details sent by email to both sides.
                    </label>
                    <label className="flex items-start gap-2 text-xs text-brand-700">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={form.insuranceConfirmed}
                        disabled={isClubhouseReservationEdit && !reservationEditable}
                        onChange={e => set('insuranceConfirmed', e.target.checked)}
                      />
                      I confirm I have, or will obtain, liability insurance for this event as required by the Agreement. RCP will follow up separately for proof.
                    </label>
                  </div>
                )}
              </div>
            )}

            {/* Description — hidden for a masked private/not-sure clubhouse reservation,
                since it would otherwise be visible to every resident just like the title. */}
            {!(wantsAnyClubhouseResource && (form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure')) && (
              <div>
                <label className="block text-sm font-medium text-brand-700 mb-1">Description <span className="text-brand-400">(optional)</span></label>
                <FormattingToolbar textareaRef={descriptionRef} onChange={v => set('description', v)} />
                <textarea
                  ref={descriptionRef}
                  className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400 resize-none"
                  rows={3}
                  value={form.description}
                  onChange={e => set('description', e.target.value)}
                  placeholder="More details about the event…"
                  maxLength={500}
                />
              </div>
            )}

            {/* External URL */}
            <div>
              <label className="block text-sm font-medium text-brand-700 mb-1">
                External Link <span className="text-brand-400">(optional)</span>
              </label>
              <input
                className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400"
                value={form.external_url}
                onChange={e => set('external_url', e.target.value)}
                placeholder="https://example.com"
              />
              <p className="text-xs text-brand-400 mt-1">Link to an external website, ticketing page, or more info</p>
            </div>

            {/* Photo — hidden for a masked private/not-sure clubhouse booking,
                same as the description above. */}
            {!(wantsAnyClubhouseResource && (form.privateAnswer === 'yes' || form.privateAnswer === 'not_sure')) && (
              <div>
                <label className="block text-sm font-medium text-brand-700 mb-1">
                  Photo <span className="text-brand-400">(optional)</span>
                </label>
                {photoPreview ? (
                  <div className="relative rounded-lg overflow-hidden border border-brand-200">
                    <img src={photoPreview} alt="Event photo preview" className="w-full max-h-48 object-contain bg-brand-50" />
                    <button
                      type="button"
                      onClick={clearPhoto}
                      aria-label="Remove photo"
                      className="absolute top-2 right-2 bg-white/90 rounded-full w-7 h-7 flex items-center justify-center shadow text-brand-700 font-bold text-sm"
                    >×</button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => photoInputRef.current?.click()}
                    className="w-full border-2 border-dashed border-brand-200 rounded-lg py-4 text-sm text-brand-500 hover:border-brand-400 hover:bg-brand-50 transition-colors"
                  >
                    📷 Add a photo or flyer
                  </button>
                )}
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/jpeg,image/jpg,image/png,image/webp,image/gif"
                  className="hidden"
                  onChange={e => {
                    const f = e.target.files?.[0]
                    if (!f) return
                    if (photoPreview && photoPreview !== existingPhotoUrl) URL.revokeObjectURL(photoPreview)
                    setPhotoFile(f)
                    setPhotoPreview(URL.createObjectURL(f))
                  }}
                />
                {photoError && <p className="text-xs text-red-500 mt-1">{photoError}</p>}
                <p className="text-xs text-brand-400 mt-1">Shown when the event is opened, as a preview in List view and on the Home page, and in the daily email.</p>
              </div>
            )}
          </div>

          <div className="flex gap-3 mt-6">
            <button
              onClick={onClose}
              className="flex-1 px-4 py-2 rounded-lg border border-brand-200 text-brand-600 text-sm hover:bg-brand-50 transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={handleSubmit}
              disabled={saving}
              className="flex-1 px-4 py-2 rounded-lg bg-brand-700 text-white text-sm hover:bg-brand-600 transition-colors disabled:opacity-50"
            >
              {saving ? 'Saving…' : (editEvent ? 'Save Changes' : 'Add Event')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── Event Detail Modal ──────────────────────────────────────────────────────

// Status labels shown to the resident/admin viewing their own booking's
// detail panel — a small local copy of ClubhouseReservationsPage.jsx's
// STATUS_LABEL, kept separate since this file doesn't share code with the
// admin page and the wording here is resident-facing, not RCP-facing.
const CLUBHOUSE_STATUS_INFO = {
  pending_rcp: { label: 'Submitted — awaiting RCP review', color: 'bg-amber-100 text-amber-700' },
  pending_payment: { label: 'Payment due', color: 'bg-orange-100 text-orange-700' },
  confirmed: { label: 'Confirmed', color: 'bg-green-100 text-green-700' },
  escalated: { label: 'Under review by the Social Committee', color: 'bg-purple-100 text-purple-700' },
  cancelled: { label: 'Cancelled', color: 'bg-gray-200 text-gray-600' },
}

// The owner of a masked (private/not-sure) clubhouse reservation sees their
// own reference title everywhere; everyone else sees the calendar's actual,
// masked title (event.title itself — "Private Event — Name"). Falls back to
// the masked title if the owner never set one. See fetchEvents' reservation_*
// fields above (Keith, 2026-09-05).
function displayTitle(event, currentUserId) {
  // A 'no'-answer booking that later gets confirmed-private via escalation
  // (ClubhouseReservationsPage.jsx's resolveEscalation) is masked the same
  // way retroactively — added 2026-09-18, same fix that made calendar_events
  // .title itself masked for everyone else. Without this, the owner alone
  // would see the generic "Private Event — Name" instead of their own
  // real title, unlike every other masked booking.
  const isMasked = event.reservation_private_answer === 'yes' || event.reservation_private_answer === 'not_sure' ||
    event.reservation_escalation_outcome === 'confirmed_private'
  if (isMasked && event.created_by === currentUserId && event.reservation_actual_title) {
    return event.reservation_actual_title
  }
  return event.title
}

function money(n) {
  return n == null ? null : `$${Number(n).toFixed(2)}`
}

// On-screen counterpart to the "booking processed" email (notify-clubhouse-
// resident-status) — same payment info, shown right on the event so a
// resident doesn't have to go dig up the email. Only rendered for the
// event's creator or a calendar admin (canView), and only when the event is
// actually a clubhouse reservation (a linked clubhouse_reservations row
// exists) — most calendar events aren't.
// Builds the ordered "what happened to this booking" trail entirely from
// timestamp/actor column pairs already on clubhouse_reservations — no
// separate audit-log table needed, since every meaningful transition this
// reservation can go through already stamps who did it and when (Keith,
// 2026-09-23: "an audit trail of what happened to a booking"). namesById
// maps a profile id to a display name; entries with no matching id fall
// back to 'System' (the one case is late_notice_sent_at, fired by the
// clubhouse-payment-check cron, nobody to attribute it to).
function buildClubhouseAuditTrail(r, namesById) {
  const name = id => (id && namesById[id]) || (id ? 'Unknown' : 'System')
  const entries = []

  if (r.created_at) {
    entries.push({ at: r.created_at, who: name(r.reserved_by), action: 'Submitted the booking' })
  }
  if (r.terms_acknowledged_at) {
    entries.push({ at: r.terms_acknowledged_at, who: name(r.reserved_by), action: 'Accepted the Clubhouse Lease Agreement / Rules & Regulations' })
  }
  if (r.acknowledged_at) {
    entries.push({ at: r.acknowledged_at, who: name(r.acknowledged_by), action: 'Acknowledged the booking — fee required' })
  }
  if (r.escalated_at) {
    entries.push({ at: r.escalated_at, who: name(r.escalated_by), action: 'Escalated to the Social Committee' })
  }
  if (r.escalation_resolved_at) {
    entries.push({
      at: r.escalation_resolved_at,
      who: name(r.escalation_resolved_by),
      action: r.escalation_outcome === 'confirmed_private' ? 'Confirmed the escalation — this is private' : 'Dismissed the escalation — not private',
    })
  }
  if (r.late_notice_sent_at) {
    entries.push({ at: r.late_notice_sent_at, who: 'System', action: 'Sent an overdue-payment notice (past the payment deadline, still unpaid)' })
  }
  if (r.check_received_at) {
    entries.push({ at: r.check_received_at, who: name(r.check_received_by), action: 'Marked the payment received' })
  }
  if (r.cancelled_at) {
    entries.push({
      at: r.cancelled_at,
      who: name(r.cancelled_by),
      action: r.cancelled_by === r.reserved_by ? 'Cancelled the booking (self)' : 'Cancelled the booking',
      detail: r.cancellation_reason || null,
    })
  }
  if (r.refund_issued_at) {
    entries.push({ at: r.refund_issued_at, who: name(r.refund_issued_by), action: 'Marked the cancellation refund issued' })
  }
  if (r.post_event_reviewed_at) {
    entries.push({
      at: r.post_event_reviewed_at,
      who: name(r.post_event_reviewed_by),
      action: 'Recorded the post-event deposit review',
      detail: Number(r.post_event_fee_amount) > 0 ? `${money(r.post_event_fee_amount)} withheld — ${r.post_event_fee_reason}` : 'No fee withheld',
    })
  }
  if (r.deposit_refund_issued_at) {
    entries.push({ at: r.deposit_refund_issued_at, who: name(r.deposit_refund_issued_by), action: 'Marked the deposit refund issued' })
  }

  return entries.sort((a, b) => new Date(a.at) - new Date(b.at))
}

function ClubhouseReservationPanel({ eventId, canView }) {
  const [reservation, setReservation] = useState(null)
  const [settings, setSettings] = useState(null)
  const [loading, setLoading] = useState(true)
  const [auditTrail, setAuditTrail] = useState([])
  const [showAudit, setShowAudit] = useState(false)

  useEffect(() => {
    if (!canView) { setLoading(false); return }
    let cancelledEffect = false
    ;(async () => {
      const { data } = await supabase
        .from('clubhouse_reservations')
        .select('status, fee_main, fee_side_room, fee_tables_chairs, fee_additional_hours, deposit_amount, total_due, payment_deadline_date, cancellation_reason, check_received_at, guest_count, extra_tables_requested, extra_chairs_requested, wants_late_end, terms_acknowledged_at, acknowledged_at, post_event_reviewed_at, post_event_fee_amount, post_event_fee_reason, deposit_refund_amount, deposit_refund_issued_at, refund_issued_at, created_at, reserved_by, acknowledged_by, check_received_by, escalated_at, escalated_by, escalation_resolved_at, escalation_resolved_by, escalation_outcome, late_notice_sent_at, cancelled_at, cancelled_by, refund_issued_by, post_event_reviewed_by, deposit_refund_issued_by')
        .eq('calendar_event_id', eventId)
        .maybeSingle()
      if (cancelledEffect) return
      setReservation(data)
      if (data?.status === 'pending_payment') {
        const { data: s } = await supabase
          .from('community_settings')
          .select('clubhouse_check_payable_to, clubhouse_check_mailing_address')
          .eq('id', 1)
          .maybeSingle()
        if (!cancelledEffect) setSettings(s)
      }
      if (data) {
        const actorIds = [...new Set([
          data.reserved_by, data.acknowledged_by, data.check_received_by, data.escalated_by,
          data.escalation_resolved_by, data.cancelled_by, data.refund_issued_by,
          data.post_event_reviewed_by, data.deposit_refund_issued_by,
        ].filter(Boolean))]
        if (actorIds.length) {
          const { data: profiles } = await supabase.from('profiles').select('id, names, surname').in('id', actorIds)
          if (!cancelledEffect) {
            const namesById = {}
            for (const p of (profiles || [])) namesById[p.id] = `${p.names ?? ''} ${p.surname ?? ''}`.trim() || 'Resident'
            setAuditTrail(buildClubhouseAuditTrail(data, namesById))
          }
        }
      }
      setLoading(false)
    })()
    return () => { cancelledEffect = true }
  }, [eventId, canView])

  if (!canView || loading || !reservation) return null

  const info = CLUBHOUSE_STATUS_INFO[reservation.status]

  return (
    <div className="mt-4 bg-brand-50 border border-brand-100 rounded-xl p-4">
      <div className="flex items-center justify-between mb-2">
        <p className="text-sm font-semibold text-brand-800">Clubhouse Reservation</p>
        {info && (
          <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${info.color}`}>{info.label}</span>
        )}
      </div>

      {(reservation.guest_count != null || reservation.extra_tables_requested > 0 || reservation.extra_chairs_requested > 0 || reservation.wants_late_end) && (
        <div className="text-sm text-brand-700 space-y-0.5 mb-2 pb-2 border-b border-brand-200">
          {reservation.guest_count != null && <p>Guests: {reservation.guest_count}</p>}
          {(reservation.extra_tables_requested > 0 || reservation.extra_chairs_requested > 0) && (
            <p>Extra: {[
              reservation.extra_tables_requested > 0 ? `${reservation.extra_tables_requested} table${reservation.extra_tables_requested === 1 ? '' : 's'}` : null,
              reservation.extra_chairs_requested > 0 ? `${reservation.extra_chairs_requested} chair${reservation.extra_chairs_requested === 1 ? '' : 's'}` : null,
            ].filter(Boolean).join(', ')}</p>
          )}
          {reservation.wants_late_end && <p className="text-amber-600">Requested to stay past the standard vacate time — pending Board approval via RCP.</p>}
        </div>
      )}

      {reservation.status === 'pending_payment' && (
        <div className="text-sm text-brand-700 space-y-1.5">
          <div className="space-y-0.5">
            {reservation.fee_main != null && <p>Main Clubhouse fee: {money(reservation.fee_main)}</p>}
            {reservation.fee_side_room != null && <p>Side Room fee: {money(reservation.fee_side_room)}</p>}
            {reservation.fee_tables_chairs != null && <p>Tables &amp; Chairs fee: {money(reservation.fee_tables_chairs)}</p>}
            {reservation.fee_additional_hours != null && <p>Additional hours fee: {money(reservation.fee_additional_hours)}</p>}
            {reservation.deposit_amount != null && <p>Security deposit: {money(reservation.deposit_amount)} (also covers cleaning if the space isn&apos;t left as required)</p>}
            <p className="font-semibold">Total due: {money(reservation.total_due)}</p>
          </div>
          {reservation.payment_deadline_date && (
            <p>Due by <span className="font-medium">{formatDate(reservation.payment_deadline_date)}</span></p>
          )}
          <div className="mt-2 pt-2 border-t border-brand-200">
            {settings?.clubhouse_check_payable_to || settings?.clubhouse_check_mailing_address ? (
              <>
                {settings.clubhouse_check_payable_to && <p>Make check payable to: <span className="font-medium">{settings.clubhouse_check_payable_to}</span></p>}
                {settings.clubhouse_check_mailing_address && <p>Mail to: <span className="font-medium">{settings.clubhouse_check_mailing_address}</span></p>}
              </>
            ) : (
              <p className="text-brand-500 italic">Payment instructions haven&apos;t been posted yet — RCP will follow up directly.</p>
            )}
          </div>
        </div>
      )}

      {reservation.status === 'confirmed' && (
        <p className="text-sm text-brand-700">
          {reservation.check_received_at ? 'Payment received — you\'re all set.' : 'No payment required — you\'re all set.'}
        </p>
      )}

      {/* Post-event deposit check-in (Keith, 2026-09-18) — the on-screen
          counterpart to the "Clubhouse deposit review" / "Deposit refund
          issued" emails, same pairing as everywhere else on this panel. Only
          appears once RCP has actually recorded a review; before that,
          nothing shows here (no "pending inspection" placeholder — keeps
          the panel quiet until there's something to report). */}
      {reservation.post_event_reviewed_at && (
        <div className="text-sm text-brand-700 mt-2 pt-2 border-t border-brand-200">
          <p className="font-semibold mb-0.5">Post-event deposit review</p>
          {Number(reservation.post_event_fee_amount) > 0 ? (
            <p>{money(reservation.post_event_fee_amount)} withheld from your deposit — {reservation.post_event_fee_reason}</p>
          ) : (
            <p>No fee was applied — the space was left as required.</p>
          )}
          {Number(reservation.deposit_refund_amount) > 0 ? (
            <p>Refund of {money(reservation.deposit_refund_amount)}{reservation.deposit_refund_issued_at ? ' has been mailed to you by check.' : ' is being processed and will be mailed to you by check.'}</p>
          ) : (
            <p>The full deposit was applied to the fee above, so no refund is due.</p>
          )}
        </div>
      )}

      {reservation.status === 'cancelled' && (
        <div className="text-sm text-brand-700 space-y-1">
          {reservation.cancellation_reason && <p>Reason: {reservation.cancellation_reason}</p>}
          {/* Refund status for a cancelled booking (Keith, 2026-09-22 — a
              cancelled reservation with a fee already paid tracked
              refund_issued_at correctly in RCP's own queue and in both
              cancellation emails, but this on-screen panel never surfaced
              it, so the calendar entry looked identical whether a refund
              was still pending or had already been mailed. No line shows
              at all when nothing was ever collected (check_received_at
              unset) — matches notify-clubhouse-cancellation, which also
              sends no refund messaging in that case. */}
          {reservation.check_received_at && (
            reservation.refund_issued_at ? (
              <p>Refund mailed to you by check on {formatTimestampDate(reservation.refund_issued_at)}.</p>
            ) : (
              <p className="text-amber-600">A refund is being processed and will be mailed to you by check.</p>
            )
          )}
        </div>
      )}

      {reservation.terms_acknowledged_at && reservation.acknowledged_at && (
        <p className="text-xs text-brand-400 mt-2 pt-2 border-t border-brand-200">
          Agreement signed by you on {formatTimestampDate(reservation.terms_acknowledged_at)} and acknowledged by RCP on {formatTimestampDate(reservation.acknowledged_at)} — together these serve as the signed Clubhouse Lease Agreement (see the{' '}
          <a href="/clubhouse-rules" target="_blank" rel="noopener noreferrer" className="underline hover:text-brand-600">Rules &amp; Regulations</a>), with the full booking details on file and included in your confirmation email.
        </p>
      )}

      {/* Audit trail (Keith, 2026-09-23) — every transition this row can go
          through already stamps who + when, so this is purely a read-out of
          fields already on the reservation, not a new log. Visible to the
          same audience that can see this panel at all (owner, calendar
          admin, or a clubhouse reviewer — canView, computed by the caller);
          collapsed by default since most people opening a booking just want
          its current status, not its history. */}
      {auditTrail.length > 0 && (
        <div className="mt-2 pt-2 border-t border-brand-200">
          <button
            type="button"
            onClick={() => setShowAudit(v => !v)}
            className="text-xs font-medium text-brand-500 hover:text-brand-700"
          >
            {showAudit ? 'Hide' : 'Show'} audit trail ({auditTrail.length}) {showAudit ? '▲' : '▼'}
          </button>
          {showAudit && (
            <ol className="mt-2 space-y-2 border-l-2 border-brand-200 pl-3">
              {auditTrail.map((e, i) => (
                <li key={i} className="text-xs text-brand-600">
                  <div className="text-brand-400">{new Date(e.at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}</div>
                  <div><span className="font-medium text-brand-800">{e.who}</span> — {e.action}</div>
                  {e.detail && <div className="text-brand-500 italic">{e.detail}</div>}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  )
}

function EventDetailModal({ event, categories, currentUserId, isCalendarAdmin, isClubhouseReviewer, onClose, onEdit, onRemove, onReport, onRsvp, onRepeat, onCommentsToggled, userRsvp, toast }) {
  const [photoZoom, setPhotoZoom] = useState(false)
  // Event creator or a calendar admin can switch comments off / back on
  const [commentsEnabled, setCommentsEnabled] = useState(event.comments_enabled !== false)
  const cat = categories.find(c => c.id === event.category_id)
  const canModify = isCalendarAdmin || event.created_by === currentUserId
  // Audit trail visibility is intentionally broader than canModify — a
  // clubhouse reviewer (RCP or committee) can SEE the trail on a booking
  // that isn't theirs and that they can't Edit/Remove from here, matching
  // Keith's ask: owner, calendar admin, or RCP. RLS on clubhouse_reservations
  // is still the real gate (a committee member's query simply returns
  // nothing for a non-escalated row), this only controls whether the panel
  // bothers to render at all.
  const canViewClubhousePanel = canModify || isClubhouseReviewer
  const upcoming = isFutureOrToday(event.event_date)
  const [showAttendees, setShowAttendees] = useState(false)
  const [attendees, setAttendees] = useState([])
  const [loadingAttendees, setLoadingAttendees] = useState(false)

  // ── Comments ──────────────────────────────────────────────────────────────
  const [comments, setComments] = useState([])
  const [loadingComments, setLoadingComments] = useState(true)
  const [newComment, setNewComment] = useState('')
  const [submittingComment, setSubmittingComment] = useState(false)
  const [showCommentReport, setShowCommentReport] = useState(false)
  const [reportCommentId, setReportCommentId] = useState(null)
  const [commentReportReason, setCommentReportReason] = useState('')

  const [commentPhotoFile, setCommentPhotoFile] = useState(null)
  const [commentPhotoPreview, setCommentPhotoPreview] = useState(null)
  const commentPhotoRef = useRef(null)
  const newCommentRef = useRef(null)
  // Reply target: { rootId (top-level comment the thread hangs from), targetId (comment actually replied to), name }
  const [replyTo, setReplyTo] = useState(null)
  const { uploading: commentPhotoUploading, error: commentPhotoError, uploadImage: uploadCommentPhoto } = useImageUpload({
    bucket: 'calendar-comments',
    maxDimension: 1200,
  })

  const fetchComments = useCallback(async () => {
    setLoadingComments(true)
    const { data, error } = await supabase
      .from('calendar_comments')
      .select('id, body, photo_url, created_by, created_at, removed, parent_comment_id')
      .eq('event_id', event.id)
      .eq('removed', false)
      .order('created_at', { ascending: true })

    if (error) { setLoadingComments(false); return }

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
  }, [event.id])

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
    setSubmittingComment(true)

    let photo_url = null
    if (commentPhotoFile) {
      photo_url = await uploadCommentPhoto(commentPhotoFile)
      if (!photo_url) { setSubmittingComment(false); return }
    }

    const { data: inserted, error } = await supabase
      .from('calendar_comments')
      .insert({ event_id: event.id, body: newComment.trim(), created_by: currentUserId, photo_url, parent_comment_id: replyTo?.rootId ?? null, reply_to_comment_id: replyTo?.targetId ?? null })
      .select('id')
      .single()
    setSubmittingComment(false)
    if (error) { toast.error('Could not add comment.'); return }
    setNewComment('')
    setReplyTo(null)
    setCommentPhotoFile(null)
    if (commentPhotoPreview) URL.revokeObjectURL(commentPhotoPreview)
    setCommentPhotoPreview(null)
    if (commentPhotoRef.current) commentPhotoRef.current.value = ''
    fetchComments()
    if (inserted?.id) notifyCommentOwner('calendar', inserted.id)
  }

  const handleRemoveComment = async (comment) => {
    if (!window.confirm('Remove this comment?')) return
    const { error } = await supabase
      .from('calendar_comments')
      .update({ removed: true })
      .eq('id', comment.id)
    if (error) { toast.error('Could not remove comment.'); return }
    deleteStoragePhoto(comment.photo_url, 'calendar-comments')
    toast.success('Comment removed.')
    fetchComments()
  }

  const openCommentReport = (commentId) => {
    setReportCommentId(commentId)
    setCommentReportReason('')
    setShowCommentReport(true)
  }

  const submitCommentReport = async () => {
    if (!commentReportReason.trim()) return
    const { error } = await supabase
      .from('blog_reports')
      .insert({ target_type: 'calendar_comment', target_id: reportCommentId, reported_by: currentUserId, reason: commentReportReason.trim() })
    if (error) { toast.error('Could not submit report.'); return }
    toast.success('Report submitted. Thank you.')
    setShowCommentReport(false)
  }

  async function fetchAttendees() {
    if (attendees.length > 0) { setShowAttendees(true); return }
    setLoadingAttendees(true)
    const { data: rsvpRows } = await supabase
      .from('calendar_rsvps')
      .select('resident_id')
      .eq('event_id', event.id)
    if (rsvpRows && rsvpRows.length > 0) {
      const ids = rsvpRows.map(r => r.resident_id)
      const { data: profiles } = await supabase
        .from('profiles')
        .select('resident_id, names, surname')
        .in('resident_id', ids)
      setAttendees(profiles?.map(p => [p.names, p.surname].filter(Boolean).join(' ')) || [])
    } else {
      setAttendees([])
    }
    setLoadingAttendees(false)
    setShowAttendees(true)
  }

  async function handleToggleComments() {
    const next = !commentsEnabled
    const { data, error } = await supabase
      .from('calendar_events')
      .update({ comments_enabled: next })
      .eq('id', event.id)
      .select('id')
    if (error || !data || data.length === 0) { toast.error('Could not change the comment setting.'); return }
    setCommentsEnabled(next)
    onCommentsToggled?.(event.id, next)
    toast.success(next ? 'Comments turned on.' : 'Comments turned off.')
  }

  function toggleAttendees() {
    if (showAttendees) { setShowAttendees(false) }
    else { fetchAttendees() }
  }

  return (
    <div className="fixed inset-0 z-[1500] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="p-6">
          {/* Category badge */}
          {cat && (
            <span
              className="inline-block text-xs font-semibold px-3 py-1 rounded-full mb-3"
              style={{ backgroundColor: cat.color + '22', color: cat.color }}
            >
              {cat.name}
            </span>
          )}

          <h2 className="font-display text-2xl text-brand-800 mb-1">{displayTitle(event, currentUserId)}</h2>

          <div className="space-y-2 mt-3 text-sm text-brand-600">
            <div className="flex items-center gap-2">
              <svg className="w-4 h-4 text-brand-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
              </svg>
              <span>{formatDate(event.event_date)}{event.event_time ? ' · ' + formatTime(event.event_time) : ''}</span>
            </div>
            {event.location && (
              <div className="flex items-center gap-2">
                <svg className="w-4 h-4 text-brand-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
                <span>{event.location}</span>
              </div>
            )}
            {event.author_name && (
              <div className="flex items-center gap-2">
                <svg className="w-4 h-4 text-brand-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                </svg>
                <span>Added by {event.author_name}</span>
              </div>
            )}
          </div>

          {/* Event photo — click for full size */}
          {event.photo_url && (
            <button
              type="button"
              onClick={() => setPhotoZoom(true)}
              aria-label="View full-size photo"
              className="mt-4 block w-full rounded-xl overflow-hidden border border-brand-100 bg-brand-50"
            >
              <img src={event.photo_url} alt={displayTitle(event, currentUserId)} loading="lazy" className="w-full max-h-72 object-contain" />
            </button>
          )}
          {photoZoom && event.photo_url && (
            <div
              className="fixed inset-0 z-[1600] bg-black/85 flex items-center justify-center p-4 cursor-zoom-out"
              onClick={() => setPhotoZoom(false)}
            >
              <img src={event.photo_url} alt={displayTitle(event, currentUserId)} className="max-w-full max-h-full object-contain rounded-lg" />
              <button type="button" aria-label="Close photo" className="absolute top-4 right-5 text-white text-3xl leading-none">×</button>
            </div>
          )}

          {event.description && (
            <p
              className="mt-4 text-sm text-brand-700 leading-relaxed"
              dangerouslySetInnerHTML={{ __html: formatUserText(event.description) }}
            />
          )}

          <ClubhouseReservationPanel eventId={event.id} canView={canViewClubhousePanel} />

          {/* External link */}
          {event.external_url && (
            <a
              href={event.external_url}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-4 flex items-center gap-2 text-sm text-brand-600 hover:text-brand-800 underline underline-offset-2"
            >
              <svg className="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
              </svg>
              <span className="break-all">{event.external_url}</span>
            </a>
          )}

          {/* RSVP + attendees */}
          {upcoming && (
            <div className="mt-5">
              <div className="flex items-center gap-3">
                <button
                  onClick={() => onRsvp(event)}
                  className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                    userRsvp
                      ? 'bg-green-100 text-green-700 hover:bg-green-200'
                      : 'bg-brand-700 text-white hover:bg-brand-600'
                  }`}
                >
                  {userRsvp ? '✓ I\'m going' : 'I\'m going'}
                </button>
                {event.rsvp_count > 0 && (
                  <button
                    onClick={toggleAttendees}
                    className="text-sm text-brand-500 hover:text-brand-700 underline underline-offset-2 transition-colors"
                  >
                    {event.rsvp_count} {event.rsvp_count === 1 ? 'person' : 'people'} going
                    <span className="ml-1">{showAttendees ? '▲' : '▼'}</span>
                  </button>
                )}
              </div>

              {/* Attendee list */}
              {showAttendees && (
                <div className="mt-3 p-3 bg-brand-50 rounded-lg">
                  {loadingAttendees ? (
                    <p className="text-xs text-brand-400">Loading…</p>
                  ) : attendees.length === 0 ? (
                    <p className="text-xs text-brand-400">No attendees found.</p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {attendees.map((name, i) => (
                        <span key={i} className="text-xs bg-white border border-brand-200 text-brand-700 px-2 py-1 rounded-full">
                          {name}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Comments */}
          <div className="mt-6 pt-4 border-t border-brand-100">
            <h3 className="text-sm font-semibold text-brand-700 mb-3">
              Comments {!loadingComments && `(${comments.length})`}
            </h3>

            {loadingComments ? (
              <p className="text-xs text-brand-400">Loading comments…</p>
            ) : comments.length === 0 ? (
              <p className="text-xs text-brand-400 italic mb-3">{commentsEnabled ? 'No comments yet — ask a question or leave a note!' : 'No comments were left on this event.'}</p>
            ) : (
              <div className="space-y-3 mb-3">
                {threads.map(thread => {
 const renderOne = (comment, isReply = false) => {
                  const isOwnComment = comment.created_by === currentUserId
                  const canRemoveComment = isCalendarAdmin || isOwnComment
                  return (
                    <div key={comment.id} className="flex gap-2.5">
                      <div className="w-7 h-7 rounded-full bg-brand-100 flex items-center justify-center text-xs font-semibold text-brand-700 flex-shrink-0 mt-0.5">
                        {(comment.author_name || 'R')[0].toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="bg-brand-50 rounded-xl px-3 py-2">
                          <div className="flex items-center justify-between gap-2 mb-0.5">
                            <span className="text-xs font-semibold text-brand-700">{comment.author_name || 'Resident'}</span>
                            <span className="text-xs text-brand-400">{formatDate(comment.created_at.slice(0, 10))}</span>
                          </div>
                          <p
                            className="text-sm text-brand-800 whitespace-pre-wrap"
                            dangerouslySetInnerHTML={{ __html: formatUserText(comment.body) }}
                          />
                          {comment.photo_url && (
                            <img src={comment.photo_url} alt="Comment attachment" loading="lazy" className="mt-2 rounded-lg max-h-40 object-cover w-full" />
                          )}
                        </div>
                        <div className="flex items-center gap-3 mt-1 pl-1">
                          {commentsEnabled && (
  <button onClick={() => startReply(thread.id, comment, isReply)} className="text-xs text-brand-500 hover:text-brand-700 font-medium">
    ↩ Reply
  </button>
)}
{!isOwnComment && (
                            <button onClick={() => openCommentReport(comment.id)} className="text-xs text-brand-400 hover:text-brand-600">
                              🚩 Report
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
        <div className="ml-5 mt-2 pl-3 border-l-2 border-brand-100 space-y-3">
          {thread.replies.map(r => renderOne(r, true))}
        </div>
      )}
    </div>
  )
                })}
              </div>
            )}

            {/* Add comment (hidden when comments are turned off) */}
            {!commentsEnabled ? (
              <p className="text-xs text-brand-500 bg-brand-50 border border-brand-100 rounded-lg px-3 py-2">
                🔕 Comments have been turned off for this event.
              </p>
            ) : (
            <div className="flex gap-2 items-start">
              <div className="flex-1">
                {replyTo && (
  <div className="flex items-center justify-between text-xs text-brand-700 bg-brand-50 rounded-lg px-3 py-1.5 mb-1.5">
    <span>↩ Replying to <strong>{replyTo.name}</strong></span>
    <button type="button" onClick={() => setReplyTo(null)} className="underline">Cancel</button>
  </div>
)}
<FormattingToolbar textareaRef={newCommentRef} onChange={setNewComment} />
                <textarea
                  ref={newCommentRef}
                  value={newComment}
                  onChange={e => setNewComment(e.target.value)}
                  placeholder={replyTo ? `Reply to ${replyTo.name}…` : 'Ask a question or leave a comment…'}
                  rows={2}
                  className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-brand-400"
                />
                {commentPhotoPreview ? (
                  <div className="relative inline-block mt-2 rounded-lg overflow-hidden border border-brand-200">
                    <img src={commentPhotoPreview} alt="Preview" className="max-h-24 object-cover" />
                    <button
                      type="button"
                      onClick={() => { setCommentPhotoFile(null); URL.revokeObjectURL(commentPhotoPreview); setCommentPhotoPreview(null); if (commentPhotoRef.current) commentPhotoRef.current.value = '' }}
                      className="absolute top-1 right-1 bg-white bg-opacity-90 rounded-full w-5 h-5 flex items-center justify-center shadow text-brand-700 font-bold text-xs"
                    >×</button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => commentPhotoRef.current?.click()}
                    className="mt-2 text-xs text-brand-500 hover:text-brand-700 flex items-center gap-1"
                  >
                    📷 Add a photo
                  </button>
                )}
                <input ref={commentPhotoRef} type="file" accept="image/jpeg,image/jpg,image/png,image/webp" className="hidden"
                  onChange={e => { const f = e.target.files?.[0]; if (!f) return; setCommentPhotoFile(f); setCommentPhotoPreview(URL.createObjectURL(f)) }} />
                {commentPhotoError && <p className="text-xs text-red-500 mt-1">{commentPhotoError}</p>}
              </div>
              <button
                onClick={handleAddComment}
                disabled={submittingComment || commentPhotoUploading || !newComment.trim()}
                className="px-3 py-2 text-sm bg-brand-700 text-white rounded-lg hover:bg-brand-600 disabled:opacity-50 transition-colors flex-shrink-0"
              >
                {commentPhotoUploading ? 'Uploading…' : submittingComment ? 'Posting…' : 'Post'}
              </button>
            </div>
            )}
          </div>

          {/* Actions */}
          <div className="flex items-center justify-between mt-6 pt-4 border-t border-brand-100">
            <div className="flex gap-2 flex-wrap">
              {canModify && (
                <>
                  <button
                    onClick={() => { onEdit(event); onClose() }}
                    className="text-xs px-3 py-1.5 rounded-lg border border-brand-200 text-brand-600 hover:bg-brand-50 transition-colors"
                  >
                    Edit
                  </button>
                  <button
                    onClick={() => onRemove(event)}
                    className="text-xs px-3 py-1.5 rounded-lg border border-red-200 text-red-600 hover:bg-red-50 transition-colors"
                  >
                    Remove
                  </button>
                </>
              )}
              {canModify && onRepeat && (
                <button
                  onClick={() => { onRepeat(event); onClose() }}
                  className="text-xs px-3 py-1.5 rounded-lg border border-brand-200 text-brand-600 hover:bg-brand-50 transition-colors"
                  title="Create a copy of this event on a new date"
                >
                  🔁 Next occurrence
                </button>
              )}
              {canModify && (
                <button
                  onClick={handleToggleComments}
                  className="text-xs px-3 py-1.5 rounded-lg border border-brand-200 text-brand-600 hover:bg-brand-50 transition-colors"
                  title={commentsEnabled ? 'Stop new comments on this event' : 'Allow comments on this event again'}
                >
                  {commentsEnabled ? '🔕 Turn off comments' : '💬 Turn on comments'}
                </button>
              )}
              {!canModify && (
                <button
                  onClick={() => onReport(event)}
                  className="text-xs px-3 py-1.5 rounded-lg border border-brand-200 text-brand-500 hover:bg-brand-50 transition-colors"
                >
                  Report
                </button>
              )}
            </div>
            <button
              onClick={onClose}
              className="text-sm text-brand-400 hover:text-brand-700 transition-colors"
            >
              Close
            </button>
          </div>
        </div>
      </div>

      {/* Report Comment modal */}
      {showCommentReport && (
        <div
          className="fixed inset-0 flex items-center justify-center p-4"
          style={{ zIndex: 1600, backgroundColor: 'rgba(0,0,0,0.5)' }}
          onClick={e => { if (e.target === e.currentTarget) setShowCommentReport(false) }}
        >
          <div className="bg-white rounded-2xl shadow-2xl p-6 w-full max-w-sm">
            <h3 className="font-display text-lg text-brand-800 mb-1">Report Comment</h3>
            <p className="text-sm text-brand-500 mb-3">Let the admin team know why this comment is inappropriate.</p>
            <textarea
              value={commentReportReason}
              onChange={e => setCommentReportReason(e.target.value)}
              placeholder="Describe the issue…"
              aria-label="Report reason"
              rows={3}
              className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-brand-400 mb-4"
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowCommentReport(false)} className="px-4 py-2 text-sm text-brand-600 hover:bg-brand-50 rounded-lg">Cancel</button>
              <button
                onClick={submitCommentReport}
                disabled={!commentReportReason.trim()}
                className="px-4 py-2 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
              >
                Submit Report
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Event Card (List View) ──────────────────────────────────────────────────

function EventCard({ event, categories, onSelect, currentUserId }) {
  const cat = categories.find(c => c.id === event.category_id)
  const upcoming = isFutureOrToday(event.event_date)
  // Only set for a clubhouse reservation surfaced via "My Events" after the
  // resident cancelled it themselves (fetchEvents' cancelledReservations
  // merge, Keith 2026-09-18) — makes it read as a closed-out record, not a
  // live upcoming booking, since it otherwise looks like any other card.
  const isCancelled = event.reservation_status === 'cancelled'

  return (
    <div
      onClick={() => onSelect(event)}
      className={`bg-white rounded-xl border border-brand-100 shadow-sm hover:shadow-md hover:border-brand-300 transition-all cursor-pointer p-4 ${
        isCancelled ? 'opacity-70' : !upcoming ? 'opacity-60' : ''
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        {/* Date column */}
        <div className="flex-shrink-0 w-14 text-center">
          <div className="text-xs text-brand-400 uppercase font-medium">
            {new Date(event.event_date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short' })}
          </div>
          <div className="text-2xl font-bold text-brand-800 leading-tight">
            {new Date(event.event_date + 'T00:00:00').getDate()}
          </div>
          <div className="text-xs text-brand-400">
            {new Date(event.event_date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short' })}
          </div>
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap mb-1">
            {isCancelled && (
              <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${CLUBHOUSE_STATUS_INFO.cancelled.color}`}>
                {CLUBHOUSE_STATUS_INFO.cancelled.label}
              </span>
            )}
            {cat && (
              <span
                className="text-xs font-semibold px-2 py-0.5 rounded-full"
                style={{ backgroundColor: cat.color + '22', color: cat.color }}
              >
                {cat.name}
              </span>
            )}
            {event.external_url && (
              <span className="text-xs text-brand-400" title="Has external link">
                <svg className="w-3.5 h-3.5 inline" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                </svg>
              </span>
            )}
          </div>
          <h3 className={`font-semibold text-brand-800 text-sm leading-snug truncate ${isCancelled ? 'line-through' : ''}`}>{displayTitle(event, currentUserId)}</h3>
          <div className="flex items-center gap-3 mt-1 text-xs text-brand-500 flex-wrap">
            {event.event_time && <span>{formatTime(event.event_time)}</span>}
            {event.location && <span>📍 {event.location}</span>}
          </div>
        </div>

        {/* Photo preview (List view only — the grid stays text-only) */}
        {event.photo_url && (
          <img
            src={event.photo_url}
            alt=""
            loading="lazy"
            className="flex-shrink-0 w-16 h-16 rounded-lg object-cover border border-brand-100 bg-brand-50"
          />
        )}

        {/* RSVP pill */}
        {upcoming && event.rsvp_count > 0 && (
          <div className="flex-shrink-0 text-xs text-green-600 font-medium bg-green-50 rounded-full px-2 py-0.5 whitespace-nowrap">
            {event.rsvp_count} going
          </div>
        )}
      </div>
    </div>
  )
}

// ─── Grid View ──────────────────────────────────────────────────────────────

function CalendarGrid({ events, categories, year, month, onSelect, currentUserId }) {
  const daysInMonth = getDaysInMonth(year, month)
  const firstDay = getFirstDayOfMonth(year, month)

  // Build event map: day → events[]
  const eventMap = {}
  events.forEach(ev => {
    const d = new Date(ev.event_date + 'T00:00:00')
    if (d.getFullYear() === year && d.getMonth() === month) {
      const day = d.getDate()
      if (!eventMap[day]) eventMap[day] = []
      eventMap[day].push(ev)
    }
  })

  const cells = []
  // Empty leading cells
  for (let i = 0; i < firstDay; i++) cells.push(null)
  for (let d = 1; d <= daysInMonth; d++) cells.push(d)

  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

  return (
    <div>
      {/* Day headers */}
      <div className="grid grid-cols-7 mb-1">
        {dayNames.map(d => (
          <div key={d} className="text-center text-xs font-semibold text-brand-400 py-1">{d}</div>
        ))}
      </div>
      {/* Cells */}
      <div className="grid grid-cols-7 gap-px bg-brand-100 border border-brand-100 rounded-xl overflow-hidden">
        {cells.map((day, i) => (
          <div
            key={i}
            className={`bg-white min-h-[80px] p-1 ${day ? '' : 'bg-brand-50'}`}
          >
            {day && (
              <>
                <div className={`text-xs font-semibold w-6 h-6 flex items-center justify-center rounded-full mb-1 ${
                  isToday(year, month, day) ? 'bg-brand-700 text-white' : 'text-brand-600'
                }`}>
                  {day}
                </div>
                <div className="space-y-0.5">
                  {(eventMap[day] || []).slice(0, 3).map(ev => {
                    const cat = categories.find(c => c.id === ev.category_id)
                    return (
                      <button
                        key={ev.id}
                        onClick={() => onSelect(ev)}
                        className="w-full text-left text-xs px-1.5 py-0.5 rounded truncate font-medium leading-tight"
                        style={{ backgroundColor: (cat?.color || '#2C5F8A') + '22', color: cat?.color || '#2C5F8A' }}
                        title={displayTitle(ev, currentUserId)}
                      >
                        {ev.external_url && '🔗 '}{ev.title}
                      </button>
                    )
                  })}
                  {(eventMap[day] || []).length > 3 && (
                    <div className="text-xs text-brand-400 px-1">+{eventMap[day].length - 3} more</div>
                  )}
                </div>
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

// ─── Report Modal ────────────────────────────────────────────────────────────

function ReportModal({ event, currentUserId, onClose, onSubmitted, toast }) {
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)

  async function handleSubmit() {
    if (!reason.trim()) return toast.error('Please provide a reason')
    setSaving(true)
    const { error } = await supabase.from('blog_reports').insert({
      target_type: 'event',
      target_id: event.id,
      reported_by: currentUserId,
      reason: reason.trim(),
    })
    setSaving(false)
    if (error) {
      toast.error('Failed to submit report')
    } else {
      toast.success('Report submitted — thank you')
      onSubmitted()
      onClose()
    }
  }

  return (
    <div className="fixed inset-0 z-[1500] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6">
        <h2 className="font-display text-xl text-brand-800 mb-1">Report Event</h2>
        <p className="text-sm text-brand-500 mb-4">Let the admin team know why this event is inappropriate.</p>
        <textarea
          className="w-full border border-brand-200 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-brand-400"
          rows={3}
          value={reason}
          onChange={e => setReason(e.target.value)}
          placeholder="Describe the issue…"
        />
        <div className="flex gap-3 mt-4">
          <button onClick={onClose} className="flex-1 px-4 py-2 rounded-lg border border-brand-200 text-brand-600 text-sm hover:bg-brand-50">Cancel</button>
          <button onClick={handleSubmit} disabled={saving} className="flex-1 px-4 py-2 rounded-lg bg-red-600 text-white text-sm hover:bg-red-700 disabled:opacity-50">
            {saving ? 'Submitting…' : 'Submit Report'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Repeat Modal ────────────────────────────────────────────────────────────

// Given a date string, return the date that is the same weekday occurrence
// in the following calendar month (e.g. 2nd Friday → 2nd Friday next month).
function nextMonthSameOccurrence(dateStr) {
  const d = new Date(dateStr + 'T00:00:00')
  const dayOfWeek = d.getDay()                        // 0=Sun … 6=Sat
  const occurrence = Math.ceil(d.getDate() / 7)       // 1st, 2nd, 3rd, 4th, (5th)

  // First day of next month
  const nextMonth = new Date(d.getFullYear(), d.getMonth() + 1, 1)
  const firstDow = nextMonth.getDay()

  // How many days until the target weekday first appears in next month?
  let offset = dayOfWeek - firstDow
  if (offset < 0) offset += 7
  // First occurrence of that weekday in next month
  let target = new Date(nextMonth)
  target.setDate(1 + offset + (occurrence - 1) * 7)

  // If we've overshot into the following month (e.g. there's no 5th Friday),
  // step back one week to land on the 4th occurrence instead.
  if (target.getMonth() !== nextMonth.getMonth()) {
    target.setDate(target.getDate() - 7)
  }

  return target.toISOString().split('T')[0]
}

function RepeatModal({ event, onClose, onConfirm }) {
  const [mode, setMode] = useState('weeks_1')  // 'weeks_1' | 'weeks_2' | 'month_same'

  const previewDate = (() => {
    const base = event.event_date
    let newDate
    if (mode === 'weeks_1') {
      const d = new Date(base + 'T00:00:00'); d.setDate(d.getDate() + 7); newDate = d.toISOString().split('T')[0]
    } else if (mode === 'weeks_2') {
      const d = new Date(base + 'T00:00:00'); d.setDate(d.getDate() + 14); newDate = d.toISOString().split('T')[0]
    } else {
      newDate = nextMonthSameOccurrence(base)
    }
    return new Date(newDate + 'T00:00:00').toLocaleDateString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', year: 'numeric'
    })
  })()

  // Describe the monthly option label dynamically
  const monthLabel = (() => {
    const d = new Date(event.event_date + 'T00:00:00')
    const occurrence = Math.ceil(d.getDate() / 7)
    const ordinals = ['', '1st', '2nd', '3rd', '4th', '5th']
    const dayName = d.toLocaleDateString('en-US', { weekday: 'long' })
    return `Next month (${ordinals[occurrence]} ${dayName})`
  })()

  const [saving, setSaving] = useState(false)

  async function handleConfirm() {
    setSaving(true)
    await onConfirm(mode)
    setSaving(false)
  }

  const options = [
    { value: 'weeks_1', label: '1 week later' },
    { value: 'weeks_2', label: '2 weeks later' },
    { value: 'month_same', label: monthLabel },
  ]

  return (
    <div className="fixed inset-0 z-[1500] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6">
        <h2 className="font-display text-xl text-brand-800 mb-1">Create Next Occurrence</h2>
        <p className="text-sm text-brand-500 mb-5">
          A copy of <strong className="text-brand-700">"{event.title}"</strong> will be created on the new date. You can edit any details afterwards.
        </p>

        <div className="space-y-3 mb-5">
          {options.map(opt => (
            <label key={opt.value} className="flex items-center gap-3 cursor-pointer p-3 rounded-lg border border-brand-100 hover:bg-brand-50 transition-colors">
              <input
                type="radio"
                name="repeat_mode"
                value={opt.value}
                checked={mode === opt.value}
                onChange={() => setMode(opt.value)}
                className="accent-brand-700"
              />
              <span className="text-sm text-brand-700 font-medium">{opt.label}</span>
            </label>
          ))}
        </div>

        <div className="bg-brand-50 rounded-lg px-4 py-2 text-sm text-brand-600 mb-5">
          📅 New date: <strong>{previewDate}</strong>
        </div>

        <div className="flex gap-3">
          <button onClick={onClose} className="flex-1 px-4 py-2 rounded-lg border border-brand-200 text-brand-600 text-sm hover:bg-brand-50">
            Cancel
          </button>
          <button onClick={handleConfirm} disabled={saving} className="flex-1 px-4 py-2 rounded-lg bg-brand-700 text-white text-sm hover:bg-brand-600 disabled:opacity-50">
            {saving ? 'Creating…' : 'Create'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Main Component ──────────────────────────────────────────────────────────

export default function SocialCalendar() {
  const { user } = useAuth()
  const toast = useToast()

  const now = new Date()
  const [viewMode, setViewMode] = useState(() => {
    // If arriving from blog with an event to open, force list mode so event is fetched
    const params = new URLSearchParams(window.location.search)
    if (params.get('openEvent')) return 'list'
    return window.innerWidth < 768 ? 'list' : 'grid'
  })
  const [currentYear, setCurrentYear] = useState(now.getFullYear())
  const [currentMonth, setCurrentMonth] = useState(now.getMonth())
  const [filterCategory, setFilterCategory] = useState('all')
  const [showPast, setShowPast] = useState(() => {
    const params = new URLSearchParams(window.location.search)
    return !!params.get('openEvent') // show past events if arriving from a blog link
  })
  const [showAll, setShowAll] = useState(() => {
    // If arriving from blog with an event to open, don't let the default
    // ~3-month list window (or the off-by-one below) hide it — an event
    // more than a few months out would otherwise never be in the fetched
    // set, so the auto-open effect below could never find it (Keith,
    // 2026-09-28: the workaround was noticing it "popped up" only once you
    // manually navigated month-by-month to where it actually lives, since
    // that branch fetches one specific month with no forward limit at all).
    const params = new URLSearchParams(window.location.search)
    return !!params.get('openEvent')
  }) // list view: ignore date bounds entirely
  const [filterMine, setFilterMine] = useState(false) // "Show my events" — only events this resident created

  const [categories, setCategories] = useState([])
  const [events, setEvents] = useState([])
  const [userRsvps, setUserRsvps] = useState(new Set())
  const [profile, setProfile] = useState(null)
  const [isCalendarAdmin, setIsCalendarAdmin] = useState(false)
  // Separate from isCalendarAdmin (app_id='admin' or calendar role='admin') —
  // this is the 'clubhouse' app_access row specifically (RCP, role='admin',
  // or Social Committee, role='user'), which is a different reviewer
  // capability entirely. Used only to let a reviewer see the audit trail on
  // a booking they wouldn't otherwise be able to Edit/Remove from this
  // calendar view (Keith, 2026-09-23) — RLS still enforces which rows a
  // committee member (escalated only) can actually read, so this can stay a
  // simple "has any clubhouse row" check without duplicating that logic.
  const [isClubhouseReviewer, setIsClubhouseReviewer] = useState(false)
  const [loading, setLoading] = useState(true)

  const [showAddModal, setShowAddModal] = useState(false)
  const [editEvent, setEditEvent] = useState(null)
  const [selectedEvent, setSelectedEvent] = useState(null)
  const [reportEvent, setReportEvent] = useState(null)
  const [repeatEvent, setRepeatEvent] = useState(null)

  const [searchParams, setSearchParams] = useSearchParams()

  // ── Auto-open event from ?openEvent=id (linked from blog) ─────────────────
  useEffect(() => {
    const openId = searchParams.get('openEvent')
    if (!openId || loading || events.length === 0) return
    const match = events.find(e => e.id === parseInt(openId))
    if (match) {
      setSelectedEvent(match)
      setSearchParams({}, { replace: true }) // clean up URL after opening
    }
  }, [searchParams, events, loading, setSearchParams])

  // ── Fetch profile + admin status ─────────────────────────────────────────
  useEffect(() => {
    if (!user) return
    async function fetchProfile() {
      const [{ data: accessRows }, { data: prof }] = await Promise.all([
        supabase.from('app_access').select('app_id, role').eq('user_id', user.id),
        supabase.from('profiles').select('resident_id, names, surname, tags').eq('id', user.id).single(),
      ])
      setProfile(prof)
      const admin = accessRows?.some(r => r.app_id === 'admin' || (r.app_id === 'calendar' && r.role === 'admin'))
      setIsCalendarAdmin(!!admin)
      setIsClubhouseReviewer(!!accessRows?.some(r => r.app_id === 'clubhouse'))
    }
    fetchProfile()
  }, [user])

  // ── Fetch categories ──────────────────────────────────────────────────────
  useEffect(() => {
    supabase.from('calendar_categories').select('*').order('name').then(({ data }) => {
      setCategories(data || [])
    })
  }, [])

  // ── Fetch events ──────────────────────────────────────────────────────────
  const fetchEvents = useCallback(async () => {
    setLoading(true)

    // Build date range for current month view (grid) or broader window (list)
    let query = supabase
      .from('calendar_events')
      .select('*')
      .eq('removed', false)
      .order('event_date', { ascending: true })
      .order('event_time', { ascending: true, nullsFirst: true })

    if (viewMode === 'grid') {
      const start = new Date(currentYear, currentMonth, 1).toISOString().split('T')[0]
      const end = new Date(currentYear, currentMonth + 1, 0).toISOString().split('T')[0]
      query = query.gte('event_date', start).lte('event_date', end)
    } else if (showAll) {
      // No date bounds at all — every event, oldest first.
    } else {
      const isCurrentRealMonth = currentYear === now.getFullYear() && currentMonth === now.getMonth()
      if (isCurrentRealMonth) {
        // Default "what's coming up" list: today (or the whole current month
        // if "Show past" is on) through 3 months ahead.
        let start
        if (showPast) {
          start = new Date(currentYear, currentMonth, 1)
        } else {
          start = new Date()
          start.setHours(0, 0, 0, 0)
        }
        query = query.gte('event_date', start.toISOString().split('T')[0])
        query = query.lte('event_date', new Date(currentYear, currentMonth + 4, 0).toISOString().split('T')[0])
      } else {
        // The month nav has moved to a specific month — show just that month
        // (same bounds as Grid view for that month), so every click of ‹ / ›
        // visibly changes what's shown instead of subtly sliding a window
        // that, with only a handful of events, often looks like it did nothing.
        const start = new Date(currentYear, currentMonth, 1).toISOString().split('T')[0]
        const end = new Date(currentYear, currentMonth + 1, 0).toISOString().split('T')[0]
        query = query.gte('event_date', start).lte('event_date', end)
      }
    }

    if (filterCategory !== 'all') {
      query = query.eq('category_id', parseInt(filterCategory))
    }

    if (filterMine && user) {
      query = query.eq('created_by', user.id)
    }

    const { data: evData } = await query

    // "My Events" should still show a booking the resident cancelled
    // themselves — Keith, 2026-09-18: it used to just vanish (calendar_
    // events.removed gets set true on cancel, and the query above always
    // filters removed=false), leaving no trace that the cancellation (and
    // any refund) was ever in motion. Only pulled in for filterMine — a
    // cancelled booking still isn't shown to anyone else, or in the
    // unfiltered calendar, just here.
    let allEvData = evData || []
    if (filterMine && user && allEvData) {
      // Built directly from clubhouse_reservations' own columns rather than
      // embedding calendar_events(*) (what this originally did) — Keith,
      // 2026-09-18 second report: the embed came back empty, most likely
      // calendar_events' own RLS (set up directly in Supabase, not tracked
      // in this repo — see README's Phase 1 note) restricting reads to
      // removed=false rows regardless of ownership, which a cancelled
      // booking's linked event always is by this point. Sidestepping that
      // table entirely for this lookup removes the dependency instead of
      // chasing down the exact policy. actual_title is guaranteed populated
      // by now — handleRemove below (and cancelReservation in
      // ClubhouseReservationsPage.jsx, RCP's side) snapshot it into
      // clubhouse_reservations at the moment of cancellation, specifically
      // so it's readable here without ever touching calendar_events again.
      const { data: cancelledReservations } = await supabase
        .from('clubhouse_reservations')
        .select('calendar_event_id, actual_title, starts_at, wants_main_clubhouse, wants_side_room, wants_tables_chairs')
        .eq('reserved_by', user.id)
        .eq('status', 'cancelled')
      const existingIds = new Set(allEvData.map(e => e.id))
      const pad = n => String(n).padStart(2, '0')
      const cancelledEvents = (cancelledReservations || [])
        .filter(r => r.calendar_event_id != null && !existingIds.has(r.calendar_event_id))
        .map(r => {
          const resourceParts = [
            r.wants_main_clubhouse && 'Main Clubhouse',
            r.wants_side_room && 'Side Room',
            r.wants_tables_chairs && 'Tables & Chairs',
          ].filter(Boolean)
          const start = new Date(r.starts_at)
          return {
            id: r.calendar_event_id,
            title: r.actual_title || resourceParts.join(' + ') || 'Clubhouse reservation',
            description: '',
            location: resourceParts.join(' + '),
            event_date: `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`,
            event_time: `${pad(start.getHours())}:${pad(start.getMinutes())}`,
            category_id: null,
            external_url: null,
            created_by: user.id,
            removed: true,
          }
        })
      allEvData = [...allEvData, ...cancelledEvents]
    }

    // Fetch RSVP counts + author names separately
    if (allEvData && allEvData.length > 0) {
      const eventIds = allEvData.map(e => e.id)

      // RSVP counts
      const { data: rsvpRows } = await supabase
        .from('calendar_rsvps')
        .select('event_id')
        .in('event_id', eventIds)

      const rsvpCounts = {}
      rsvpRows?.forEach(r => {
        rsvpCounts[r.event_id] = (rsvpCounts[r.event_id] || 0) + 1
      })

      // User's own RSVPs
      if (user) {
        const { data: myProfile } = await supabase
          .from('profiles')
          .select('resident_id')
          .eq('id', user.id)
          .single()
        if (myProfile) {
          const { data: myRsvps } = await supabase
            .from('calendar_rsvps')
            .select('event_id')
            .eq('resident_id', myProfile.resident_id)
            .in('event_id', eventIds)
          setUserRsvps(new Set(myRsvps?.map(r => r.event_id) || []))
        }
      }

      // Author names — fetch profiles for created_by UUIDs
      const authorIds = [...new Set(allEvData.map(e => e.created_by).filter(Boolean))]
      const { data: authorProfiles } = await supabase
        .from('profiles')
        .select('id, names, surname')
        .in('id', authorIds)
      const authorMap = {}
      authorProfiles?.forEach(p => {
        authorMap[p.id] = [p.names, p.surname].filter(Boolean).join(' ')
      })

      // A masked booking's real title (Keith, 2026-09-05): the owner should
      // still see their own reference title everywhere — the list card, the
      // detail card, not just the Edit modal — while everyone else keeps
      // seeing the "Private Event — Name" placeholder that's actually
      // stored in calendar_events.title. Fetched here so displayTitle()
      // below can decide per-viewer at render time.
      const { data: reservationRows } = await supabase
        .from('clubhouse_reservations')
        .select('calendar_event_id, actual_title, private_event_answer, escalation_outcome, status')
        .in('calendar_event_id', eventIds)
      const reservationMap = {}
      reservationRows?.forEach(r => { reservationMap[r.calendar_event_id] = r })

      setEvents(allEvData.map(ev => ({
        ...ev,
        rsvp_count: rsvpCounts[ev.id] || 0,
        author_name: authorMap[ev.created_by] || 'Resident',
        reservation_actual_title: reservationMap[ev.id]?.actual_title || null,
        reservation_private_answer: reservationMap[ev.id]?.private_event_answer || null,
        reservation_escalation_outcome: reservationMap[ev.id]?.escalation_outcome || null,
        reservation_status: reservationMap[ev.id]?.status || null,
      })))
    } else {
      setEvents([])
      setUserRsvps(new Set())
    }

    setLoading(false)
  }, [viewMode, currentYear, currentMonth, filterCategory, showPast, showAll, filterMine, user])

  useEffect(() => { fetchEvents() }, [fetchEvents])

  // ── RSVP toggle ───────────────────────────────────────────────────────────
  async function handleRsvp(event) {
    if (!profile) return
    const has = userRsvps.has(event.id)
    if (has) {
      await supabase.from('calendar_rsvps').delete()
        .eq('event_id', event.id)
        .eq('resident_id', profile.resident_id)
    } else {
      await supabase.from('calendar_rsvps').insert({
        event_id: event.id,
        resident_id: profile.resident_id,
      })
    }
    fetchEvents()
    // Update detail modal if open
    if (selectedEvent?.id === event.id) {
      setSelectedEvent(ev => ev ? { ...ev, rsvp_count: has ? ev.rsvp_count - 1 : ev.rsvp_count + 1 } : null)
    }
  }

  // ── Remove event ──────────────────────────────────────────────────────────
  async function handleRemove(event) {
    if (!window.confirm(`Remove "${event.title}"? This cannot be undone.`)) return

    // If this is a clubhouse reservation, cancelling it needs to update the
    // reservation record too, not just pull the event off the calendar — see
    // Reservations/REQUIREMENTS.md 2.9. A resident can cancel their own
    // booking either before or after the fee's been paid: before, it just
    // cancels (and drops out of RCP's queue on its own, nothing further
    // needed); after, RCP is notified a refund needs processing.
    const { data: reservation } = await supabase
      .from('clubhouse_reservations')
      .select('id, status, check_received_at')
      .eq('calendar_event_id', event.id)
      .maybeSingle()

    if (reservation && reservation.status !== 'cancelled') {
      const reason = window.prompt('Any reason you\'d like to share with RCP? (optional)')
      const { error: cancelError } = await supabase
        .from('clubhouse_reservations')
        .update({
          status: 'cancelled',
          cancelled_at: new Date().toISOString(),
          cancelled_by: user.id,
          cancellation_reason: reason || null,
          // Snapshot the real title now, while it's still readable off the
          // event that's about to be removed — fetchEvents' "My Events"
          // cancelled-booking lookup reads this back later without ever
          // touching calendar_events again (Keith, 2026-09-18 second
          // report; see the comment there for why).
          actual_title: event.reservation_actual_title || event.title,
        })
        .eq('id', reservation.id)
      if (cancelError) {
        toast.error('Failed to cancel the reservation')
        return
      }
      if (reservation.check_received_at) notifyClubhouseCancellation(reservation.id) // fire-and-forget — RCP needs to process a refund
    }

    const { error } = await supabase.from('calendar_events').update({ removed: true }).eq('id', event.id)
    if (error) {
      toast.error('Failed to remove event')
    } else {
      toast.success('Event removed')
      setSelectedEvent(null)
      fetchEvents()
    }
  }

  // ── Repeat event (create next occurrence) ────────────────────────────────
  async function handleRepeat(event, mode) {
    let newDate
    if (mode === 'weeks_1') {
      const d = new Date(event.event_date + 'T00:00:00'); d.setDate(d.getDate() + 7); newDate = d.toISOString().split('T')[0]
    } else if (mode === 'weeks_2') {
      const d = new Date(event.event_date + 'T00:00:00'); d.setDate(d.getDate() + 14); newDate = d.toISOString().split('T')[0]
    } else {
      newDate = nextMonthSameOccurrence(event.event_date)
    }
    const payload = {
      title: event.title,
      description: event.description,
      location: event.location,
      event_date: newDate,
      event_time: event.event_time || null,
      category_id: event.category_id,
      external_url: event.external_url || null,
      photo_url: event.photo_url || null,
      created_by: user.id,
    }

    // A clubhouse-booked event's resource selections, guest count, and
    // private-event answer live on clubhouse_reservations, not on the
    // calendar_events row copied above — "Next occurrence" was silently
    // turning a reservation into a plain calendar entry with nothing behind
    // it (Keith, 2026-10-02: clicked Main Clubhouse, 20 guests, private
    // answer "No" — none of that carried to the repeat). Fetch the original
    // reservation (null for a plain event — unchanged behavior below) and,
    // if one exists, carry its selections forward into a fresh reservation
    // for the new date: same status/fee logic a brand-new submission gets
    // (recalculated against today's settings, RCP notified if private/not
    // sure), not a stale copy of the original's fees.
    const { data: reservation } = await supabase
      .from('clubhouse_reservations')
      .select('wants_main_clubhouse, wants_side_room, wants_tables_chairs, extra_tables_requested, extra_chairs_requested, guest_count, private_event_answer, wants_late_end, starts_at, ends_at, liability_insurance_confirmed, escalation_outcome')
      .eq('calendar_event_id', event.id)
      .maybeSingle()

    const { data: newEvent, error } = await supabase.from('calendar_events').insert(payload).select('id').single()
    if (error) {
      toast.error('Failed to create next occurrence')
      return
    }

    if (!reservation) {
      toast.success('Next occurrence created!')
      setRepeatEvent(null)
      fetchEvents()
      return
    }

    const { data: settings } = await supabase
      .from('community_settings')
      .select('clubhouse_main_fee, clubhouse_side_room_fee, clubhouse_tables_chairs_fee, clubhouse_security_deposit, clubhouse_payment_deadline_days, clubhouse_additional_hour_fee')
      .eq('id', 1)
      .maybeSingle()

    const startTime = reservation.starts_at.slice(11, 16)
    const endTime = reservation.ends_at.slice(11, 16)
    const [startH, startM] = startTime.split(':').map(Number)
    const [endH, endM] = endTime.split(':').map(Number)
    const reservationMinutes = (endH * 60 + endM) - (startH * 60 + startM)
    const extraHours = Math.ceil(Math.max(0, reservationMinutes - 360) / 60)
    // 2.30: a committee-confirmed-private original repeats as private too,
    // carrying the determination forward — otherwise "Next occurrence" would
    // recreate it as a public, unmasked, no-fee booking.
    const committeePrivate = reservation.escalation_outcome === 'confirmed_private'
    const isPrivateOrUnsure = committeePrivate || reservation.private_event_answer === 'yes' || reservation.private_event_answer === 'not_sure'

    const reservationPayload = {
      calendar_event_id: newEvent.id,
      reserved_by: user.id,
      wants_main_clubhouse: reservation.wants_main_clubhouse,
      wants_side_room: reservation.wants_side_room,
      wants_tables_chairs: reservation.wants_tables_chairs,
      extra_tables_requested: reservation.extra_tables_requested,
      extra_chairs_requested: reservation.extra_chairs_requested,
      starts_at: `${newDate}T${startTime}:00`,
      ends_at: `${newDate}T${endTime}:00`,
      private_event_answer: reservation.private_event_answer,
      guest_count: reservation.guest_count,
      wants_late_end: reservation.wants_late_end,
      status: isPrivateOrUnsure ? 'pending_rcp' : 'confirmed',
      ...(committeePrivate ? { escalation_outcome: 'confirmed_private' } : {}),
      actual_title: isPrivateOrUnsure ? (event.reservation_actual_title || null) : null,
      ...(isPrivateOrUnsure ? {
        fee_main: reservation.wants_main_clubhouse ? settings?.clubhouse_main_fee : null,
        fee_side_room: reservation.wants_side_room ? settings?.clubhouse_side_room_fee : null,
        fee_tables_chairs: reservation.wants_tables_chairs ? settings?.clubhouse_tables_chairs_fee : null,
        fee_additional_hours: extraHours > 0 ? extraHours * Number(settings?.clubhouse_additional_hour_fee) : null,
        deposit_amount: settings?.clubhouse_security_deposit,
        payment_deadline_days_snapshot: settings?.clubhouse_payment_deadline_days,
        liability_insurance_confirmed: reservation.liability_insurance_confirmed,
        terms_acknowledged_at: new Date().toISOString(),
      } : {}),
    }

    const { data: newReservation, error: reservationError } = await supabase
      .from('clubhouse_reservations')
      .insert(reservationPayload)
      .select('id')
      .single()

    if (reservationError) {
      // Roll back the orphaned event — same reasoning as the brand-new-
      // reservation path in EventModal (Scenario 7, 2026-09-05).
      await supabase.from('calendar_events').update({ removed: true }).eq('id', newEvent.id)
      if (reservationError.message?.includes('no_double_book')) {
        toast.error('That time is already booked for this space — please pick a different repeat option, or edit the new entry to a free time.')
      } else {
        console.error('Failed to create clubhouse reservation for next occurrence', reservationError)
        toast.error('Failed to create the reservation for the next occurrence')
      }
      setRepeatEvent(null)
      fetchEvents()
      return
    }

    if (isPrivateOrUnsure && newReservation?.id) notifyClubhouseRcp(newReservation.id)
    toast.success(isPrivateOrUnsure ? 'Reservation submitted — awaiting RCP review' : 'Reservation confirmed!')
    setRepeatEvent(null)
    fetchEvents()
  }

  // ── Month navigation ──────────────────────────────────────────────────────
  // Navigating by month always exits "Show All" — it's a distinct mode, and
  // clicking ‹ / › or the month label is a clear signal to browse a specific
  // period again instead.
  function prevMonth() {
    setShowAll(false)
    if (currentMonth === 0) { setCurrentMonth(11); setCurrentYear(y => y - 1) }
    else setCurrentMonth(m => m - 1)
  }
  function nextMonth() {
    setShowAll(false)
    if (currentMonth === 11) { setCurrentMonth(0); setCurrentYear(y => y + 1) }
    else setCurrentMonth(m => m + 1)
  }
  function goToToday() {
    setShowAll(false)
    setCurrentYear(now.getFullYear())
    setCurrentMonth(now.getMonth())
  }

  // "Show my events" — switches into list view filtered to this resident's
  // own events. Also turns "Show All" on (Keith, 2026-09-05): a resident's
  // own bookings can sit months out (a clubhouse/pickleball reservation,
  // say), and the default "today + 3 months" list window was hiding those
  // until the calendar was manually scrolled out to that month — My Events
  // is specifically the "everything that's mine" view, so it shouldn't
  // have a hidden date cap. Turning My Events back off turns Show All back
  // off too, so it doesn't silently leave the whole community calendar
  // unbounded — same "today forward" default as before. Month nav still
  // exits both, same as it already exits Show All elsewhere.
  function toggleMine() {
    setFilterMine(m => {
      const next = !m
      setShowAll(next)
      if (next) {
        setViewMode('list')
        setShowPast(false)
        setCurrentYear(now.getFullYear())
        setCurrentMonth(now.getMonth())
      }
      return next
    })
  }

  // ── Can current user create events ───────────────────────────────────────
  // Keeps the list and the open detail card in step after comments are switched on/off
  const handleCommentsToggled = (eventId, enabled) => {
    setEvents(prev => prev.map(ev => (ev.id === eventId ? { ...ev, comments_enabled: enabled } : ev)))
    setSelectedEvent(prev => (prev && prev.id === eventId ? { ...prev, comments_enabled: enabled } : prev))
  }

  const canCreate = isCalendarAdmin || !!profile

  // ── Filtered events for list view ─────────────────────────────────────────
  const listEvents = events

  return (
    <div>
      {/* Header */}
      <div className="flex items-start justify-between mb-6 gap-4 flex-wrap">
        <div>
          <h1 className="font-display text-3xl text-brand-800">Social Calendar</h1>
          <p className="text-brand-500 text-sm mt-1">Community events and activities</p>
        </div>
        {canCreate && (
          <button
            onClick={() => { setEditEvent(null); setShowAddModal(true) }}
            className="flex items-center gap-2 px-4 py-2 bg-gold-500 hover:bg-gold-400 text-brand-900 font-semibold text-sm rounded-lg transition-colors shadow-sm"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
            </svg>
            Add Event
          </button>
        )}
      </div>

      {/* Controls */}
      <div className="flex items-center gap-3 mb-5 flex-wrap">
        {/* View toggle */}
        <div className="flex rounded-lg border border-brand-200 overflow-hidden text-sm">
          <button
            onClick={() => setViewMode('list')}
            className={`px-3 py-1.5 transition-colors ${viewMode === 'list' ? 'bg-brand-700 text-white' : 'text-brand-600 hover:bg-brand-50'}`}
          >
            List
          </button>
          <button
            onClick={() => setViewMode('grid')}
            className={`px-3 py-1.5 transition-colors ${viewMode === 'grid' ? 'bg-brand-700 text-white' : 'text-brand-600 hover:bg-brand-50'}`}
          >
            Grid
          </button>
        </div>

        {/* Month nav */}
        <div className="flex items-center gap-2">
          <button onClick={prevMonth} className="p-1.5 rounded-lg border border-brand-200 hover:bg-brand-50 transition-colors">
            <svg className="w-4 h-4 text-brand-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </button>
          <button onClick={goToToday} className="text-sm font-medium text-brand-700 min-w-[140px] text-center hover:text-brand-900 transition-colors">
            {monthLabel(currentYear, currentMonth)}
          </button>
          <button onClick={nextMonth} className="p-1.5 rounded-lg border border-brand-200 hover:bg-brand-50 transition-colors">
            <svg className="w-4 h-4 text-brand-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </button>
        </div>

        {/* Category filter */}
        <select
          value={filterCategory}
          onChange={e => setFilterCategory(e.target.value)}
          className="border border-brand-200 rounded-lg px-3 py-1.5 text-sm text-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-400"
        >
          <option value="all">All categories</option>
          {categories.map(cat => (
            <option key={cat.id} value={cat.id}>{cat.name}</option>
          ))}
        </select>

        {/* My events toggle — always visible; switches into list view */}
        <button
          onClick={toggleMine}
          className={`text-sm px-3 py-1.5 rounded-lg border transition-colors ${
            filterMine ? 'bg-gold-100 border-gold-400 text-brand-800 font-medium' : 'border-brand-200 text-brand-500 hover:bg-brand-50'
          }`}
        >
          {filterMine ? '✓ My Events' : 'My Events'}
        </button>

        {/* Show past toggle (list only) — moot once "Show All" is on */}
        {viewMode === 'list' && !showAll && (
          <button
            onClick={() => setShowPast(p => !p)}
            className={`text-sm px-3 py-1.5 rounded-lg border transition-colors ${
              showPast ? 'bg-brand-100 border-brand-300 text-brand-700' : 'border-brand-200 text-brand-500 hover:bg-brand-50'
            }`}
          >
            {showPast ? 'Hiding past' : 'Show past'}
          </button>
        )}

        {/* Show All toggle (list only) — every event, no date filtering */}
        {viewMode === 'list' && (
          <button
            onClick={() => setShowAll(a => !a)}
            className={`text-sm px-3 py-1.5 rounded-lg border transition-colors ${
              showAll ? 'bg-gold-100 border-gold-400 text-brand-800 font-medium' : 'border-brand-200 text-brand-500 hover:bg-brand-50'
            }`}
          >
            {showAll ? '✓ Showing All' : 'Show All'}
          </button>
        )}
      </div>

      {/* Content */}
      {loading ? (
        <div className="text-center py-16 text-brand-400 text-sm">Loading events…</div>
      ) : viewMode === 'grid' ? (
        <CalendarGrid
          events={events}
          categories={categories}
          year={currentYear}
          month={currentMonth}
          onSelect={setSelectedEvent}
          currentUserId={user?.id}
        />
      ) : (
        <div className="space-y-3">
          {listEvents.length === 0 ? (
            <div className="text-center py-16 text-brand-400">
              <div className="text-4xl mb-3">📅</div>
              <p className="text-sm">No events found.</p>
              {canCreate && (
                <button
                  onClick={() => setShowAddModal(true)}
                  className="mt-3 text-sm text-brand-600 underline hover:text-brand-800"
                >
                  Add the first event
                </button>
              )}
            </div>
          ) : (
            listEvents.map(ev => (
              <EventCard
                key={ev.id}
                event={ev}
                categories={categories}
                onSelect={setSelectedEvent}
                currentUserId={user?.id}
              />
            ))
          )}
        </div>
      )}

      {/* Modals */}
      {(showAddModal || editEvent) && (
        <EventModal
          categories={categories}
          editEvent={editEvent}
          profile={profile}
          isCalendarAdmin={isCalendarAdmin}
          toast={toast}
          user={user}
          onClose={() => { setShowAddModal(false); setEditEvent(null) }}
          onSaved={fetchEvents}
        />
      )}

      {selectedEvent && (
        <EventDetailModal
          event={selectedEvent}
          categories={categories}
          currentUserId={user?.id}
          isCalendarAdmin={isCalendarAdmin}
          isClubhouseReviewer={isClubhouseReviewer}
          onClose={() => setSelectedEvent(null)}
          onEdit={ev => { setEditEvent(ev); setSelectedEvent(null) }}
          onRemove={ev => handleRemove(ev)}
          onReport={ev => { setReportEvent(ev); setSelectedEvent(null) }}
          onRsvp={handleRsvp}
          onRepeat={ev => { setRepeatEvent(ev); setSelectedEvent(null) }}
          onCommentsToggled={handleCommentsToggled}
          userRsvp={userRsvps.has(selectedEvent.id)}
          toast={toast}
        />
      )}

      {reportEvent && (
        <ReportModal
          event={reportEvent}
          currentUserId={user?.id}
          toast={toast}
          onClose={() => setReportEvent(null)}
          onSubmitted={fetchEvents}
        />
      )}

      {repeatEvent && (
        <RepeatModal
          event={repeatEvent}
          onClose={() => setRepeatEvent(null)}
          onConfirm={(mode) => handleRepeat(repeatEvent, mode)}
        />
      )}
    </div>
  )
}
