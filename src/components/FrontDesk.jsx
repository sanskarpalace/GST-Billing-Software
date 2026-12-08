import { useState, useEffect } from 'react';
import { BedDouble, Plus, LogIn, LogOut, Trash2, X, Pencil, CalendarDays, ReceiptText, Package, Check, CalendarPlus } from 'lucide-react';
import { toast } from './Toast';
import HelpButton from './HelpButton';
import { getAllRooms, saveRoom, deleteRoom, getAllBookings, saveBooking, deleteBooking, getAllClients, saveClient, getAllReceipts } from '../store';
import { localToday, formatCurrency, planEventIdBackfill, eventKey } from '../utils';

// ---- date helpers (local, YYYY-MM-DD) ----
const isoAddDays = (iso, n) => {
  const d = iso ? new Date(iso + 'T00:00:00') : new Date();
  d.setDate(d.getDate() + n);
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};
const nightsBetween = (a, b) => {
  if (!a || !b) return 0;
  const d1 = new Date(a + 'T00:00:00'), d2 = new Date(b + 'T00:00:00');
  if (isNaN(d1.getTime()) || isNaN(d2.getTime())) return 0;
  const n = Math.round((d2 - d1) / 86400000);
  return n > 0 ? n : 0;
};
const fmtDate = (iso) => (iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '');
// A booking "covers" a day when checkIn <= day < checkOut (checkout day is free).
// Stays: checkout day is free (checkIn <= day < checkOut). Event blocks are
// inclusive of both ends, so a single-day event (from == to) still blocks it.
const coversDay = (b, day) => {
  if (!b.checkIn || !b.checkOut) return false;
  if (b.kind === 'block') return b.checkIn <= day && day <= b.checkOut;
  return b.checkIn <= day && day < b.checkOut;
};
const isActive = (b) => b && b.status !== 'cancelled' && b.status !== 'checked-out' && b.status !== 'released';
// Whether a booking physically holds the room on `day` for the LIVE board.
// A CHECKED-IN stay keeps the room for as long as it stays checked-in — through
// the checkout day and any overstay — because "checked-in" means the guest has
// not actually left yet; only the real check-out frees it. Reserved stays and
// event blocks hold the room over their date range (checkout day free for the
// next guest, per coversDay).
const occupiesToday = (b, day) => {
  if (!isActive(b)) return false;
  if (b.kind !== 'block' && b.status === 'checked-in') return (b.checkIn || '') <= day;
  return coversDay(b, day);
};
// eventKey (shared with the receipt picker + backfill) groups blocks by eventId
// when present, else by name — see utils.js.

const STATUS = {
  vacant:   { label: 'Vacant',   color: '#059669', bg: 'rgba(5,150,105,0.10)' },
  occupied: { label: 'Occupied', color: '#dc2626', bg: 'rgba(220,38,38,0.10)' },
  reserved: { label: 'Reserved', color: '#d97706', bg: 'rgba(217,119,6,0.10)' },
  blocked:  { label: 'Blocked',  color: '#7c3aed', bg: 'rgba(124,58,237,0.10)' },
};

// Save a booking; if the server rejects it as a conflict (409), offer the
// operator a deliberate override (e.g. an event ended early and the room is
// genuinely free for a late walk-in). Returns true if saved.
async function saveWithOverride(booking) {
  try {
    await saveBooking(booking);
    return true;
  } catch (e) {
    if (e && e.status === 409) {
      const c = (e.body && e.body.conflicts && e.body.conflicts[0]) || null;
      const who = c ? (c.kind === 'block' ? `event "${c.eventName || ''}"` : `guest ${c.guestName || ''}`) : 'another booking';
      const when = c ? ` (${fmtDate(c.checkIn)}–${fmtDate(c.checkOut)})` : '';
      if (window.confirm(`A room here is already booked/blocked by ${who}${when}.\n\nThis is usually a double-booking. Override and save anyway? (e.g. the event ended early or the room was freed)`)) {
        await saveBooking(booking, { force: true });
        return true;
      }
      return false;
    }
    throw e;
  }
}

export default function FrontDesk({ profile, onCreateInvoiceFromStay, onOpenReceipts }) {
  const [rooms, setRooms] = useState([]);
  const [bookings, setBookings] = useState([]);
  const [receipts, setReceipts] = useState([]);
  const [tab, setTab] = useState('board');
  const [loading, setLoading] = useState(true);
  const [roomModal, setRoomModal] = useState(null);     // room object (new = {})
  const [bookingModal, setBookingModal] = useState(null); // { mode, roomId?, booking? }
  const [blockModal, setBlockModal] = useState(false);
  const [blockSearch, setBlockSearch] = useState('');
  const [blockFilter, setBlockFilter] = useState('all'); // all | upcoming | past
  const [eventDetail, setEventDetail] = useState(null);   // selected event name
  const [itemsModal, setItemsModal] = useState(null);     // booking whose room-items are being edited
  const [checkoutModal, setCheckoutModal] = useState(null); // booking being checked out (actual-nights dialog)
  const [extendModal, setExtendModal] = useState(null);   // booking whose stay is being extended
  const [stayDetail, setStayDetail] = useState(null);     // past stay whose details are being viewed (History)

  const currency = profile?.currency || 'INR';
  const today = localToday();

  const load = async () => {
    setLoading(true);
    try {
      const [r, b, rc] = await Promise.all([getAllRooms(), getAllBookings(), getAllReceipts().catch(() => [])]);
      setRooms(r);
      setReceipts(Array.isArray(rc) ? rc : []);
      // One-time migration: give legacy event blocks (created before eventId
      // existed) a stable id, grouped by name. Acts only on the first load that
      // finds un-keyed blocks; afterwards the plan is empty, so this is a no-op.
      const toFix = planEventIdBackfill(b);
      if (toFix.length) {
        for (const blk of toFix) { try { await saveBooking(blk, { force: true }); } catch { /* retried next load */ } }
        setBookings(await getAllBookings());
        toast(`Updated grouping for ${toFix.length} older event block${toFix.length > 1 ? 's' : ''}`, 'success');
      } else {
        setBookings(b);
      }
    } catch { toast('Could not load front desk data', 'error'); }
    setLoading(false);
  };
  useEffect(() => { load(); }, []);

  const roomById = (id) => rooms.find((r) => r.id === id);
  // Split a list of space ids into guest rooms vs. venues (halls/outdoor).
  const splitSpaces = (ids) => {
    const roomsOut = [], venues = [];
    for (const id of ids || []) { const r = roomById(id); if (!r) continue; (r.isHall ? venues : roomsOut).push(r.number); }
    return { rooms: roomsOut, venues };
  };
  // A room can have more than one booking touching the same day — e.g. a
  // departing checked-in guest AND an arriving reservation (turnover), or a
  // stay alongside an event block. Return them all, live occupant first, then
  // block, then reservations by date, so the board can show every one.
  const roomBookingsToday = (roomId) => {
    const here = bookings.filter((b) => (b.roomIds || []).includes(roomId) && occupiesToday(b, today));
    const rank = (b) => (b.status === 'checked-in' ? 0 : b.kind === 'block' ? 1 : 2);
    return here.sort((a, b) => rank(a) - rank(b) || (a.checkIn || '').localeCompare(b.checkIn || ''));
  };
  // Status of a single booking for today (border colour, chips, actions).
  const bookingStatus = (b) => {
    if (b.kind === 'block') return { key: 'blocked' };
    if (b.status === 'checked-in') return { key: 'occupied', departing: b.checkOut === today, overdue: (b.checkOut || '') < today };
    return { key: 'reserved', arriving: b.checkIn === today };
  };
  // Primary (card-level) status = the first booking by the ranking above.
  const roomStatus = (room) => {
    const b = roomBookingsToday(room.id)[0];
    if (!b) return { key: 'vacant', booking: null };
    return { ...bookingStatus(b), booking: b };
  };

  // ---- actions ----
  // Status transitions (check-in / check-out / cancel) on an existing booking
  // must never be blocked by conflict validation — they don't create new
  // overlaps — so they always force.
  const persistBooking = async (b) => { try { await saveBooking(b, { force: true }); await load(); return true; } catch { toast('Save failed', 'error'); return false; } };

  const doCheckIn = async (b) => { if (await persistBooking({ ...b, status: 'checked-in', checkedInAt: new Date().toISOString() })) toast(`${b.guestName || 'Guest'} checked in`, 'success'); };

  // Persist the list of items issued to a room (amenities to collect back and/or
  // chargeable extras). Stored on the booking so it survives reload and syncs.
  const saveRoomItems = async (booking, roomItems, roomTaxPercent) => {
    if (await persistBooking({ ...booking, roomItems, roomTaxPercent })) { setItemsModal(null); toast('Room items saved', 'success'); }
  };

  // Build the pre-filled GST invoice for a stay (used by checkout-and-bill and
  // by the "Bill" action in History for an already-checked-out stay).
  const billFromBooking = (b) => {
    const nights = nightsBetween(b.checkIn, b.checkOut) || 1;
    const roomTax = Number(b.roomTaxPercent) || 0; // room GST %, user decides (0 = none)
    const roomNos = (b.roomIds || []).map((id) => roomById(id)?.number).filter(Boolean).join(', ');
    const items = (b.roomIds || []).map((id, i) => {
      const room = roomById(id);
      return {
        id: `${Date.now()}_${i}`,
        name: [room?.type, room?.number ? `(Room ${room.number})` : ''].filter(Boolean).join(' ') || 'Room charges',
        hsn: '996311', quantity: nights, unit: 'Day',
        rate: Number(b.ratePerNight || room?.baseRate || 0),
        discount: 0, taxPercent: roomTax, cessPercent: 0,
      };
    });
    if (!items.length) items.push({ id: `${Date.now()}`, name: 'Room charges', hsn: '996311', quantity: nights, unit: 'Day', rate: Number(b.ratePerNight || 0), discount: 0, taxPercent: roomTax, cessPercent: 0 });
    // Chargeable extras issued to the room (dinner, water, cold drinks, laundry…)
    // flow onto the same invoice as their own line items, after room charges.
    (b.roomItems || []).filter((it) => it.chargeable && Number(it.rate) > 0).forEach((it, i) => {
      items.push({
        id: `${Date.now()}_x${i}`,
        name: it.name || 'Extra',
        hsn: it.hsn || '', unit: it.unit || 'Nos',
        quantity: Number(it.qty) || 1,
        rate: Number(it.rate) || 0,
        discount: 0, taxPercent: Number(it.taxPercent) || 0, cessPercent: 0,
      });
    });
    onCreateInvoiceFromStay({
      clientName: b.guestName || '',
      invoiceType: 'tax-invoice',
      data: {
        client: { name: b.guestName || '', companyName: b.companyName || '', phone: b.guestPhone || '', gstin: b.guestGstin || '', address: b.address || '', city: '', pin: '', state: '', country: 'India', email: '', isSEZ: false },
        items,
        details: { checkIn: b.checkIn, checkOut: b.checkOut, roomNo: roomNos, guests: b.guests || '', invoiceDate: today },
        invoiceType: 'tax-invoice',
      },
    });
  };

  // Build a GST invoice for a whole event: the agreed event total as a single
  // line, pre-filled into the invoice editor (the user can itemise further).
  const billFromEvent = (days, evName, total) => {
    const allIds = [...new Set(days.flatMap((d) => d.roomIds || []))];
    const roomNos = allIds.map((id) => roomById(id)?.number).filter(Boolean).join(', ');
    const from = days[0]?.checkIn, to = days[days.length - 1]?.checkOut;
    onCreateInvoiceFromStay({
      clientName: evName,
      invoiceType: 'tax-invoice',
      data: {
        client: { name: evName, companyName: '', phone: '', gstin: '', address: '', city: '', pin: '', state: '', country: 'India', email: '', isSEZ: false },
        items: [{ id: `${Date.now()}`, name: `Event — ${evName}`, hsn: '', quantity: 1, unit: 'Event', rate: Number(total) || 0, discount: 0, taxPercent: 5, cessPercent: 0 }],
        details: { checkIn: from, checkOut: to, roomNo: roomNos, guests: '', invoiceDate: today },
        invoiceType: 'tax-invoice',
      },
    });
  };

  // Open the Receipts screen pre-filled for this event (advance against it).
  const receiptForEvent = (eventRef, evName, amount) => {
    try { sessionStorage.setItem('sp_receiptPrefill', JSON.stringify({ eventId: eventRef, eventName: evName, amount: amount > 0 ? amount : '' })); } catch { /* ignore */ }
    if (onOpenReceipts) onOpenReceipts();
  };

  // Checkout dialog confirms the ACTUAL check-out date (which may differ from
  // the booked one — early departure or a late/extended stay), writes it onto
  // the booking so the invoice bills real nights (min 1), then bills.
  const confirmCheckout = async (b, actualCheckOut) => {
    const updated = { ...b, checkOut: actualCheckOut, status: 'checked-out', checkedOutAt: new Date().toISOString() };
    if (!(await persistBooking(updated))) return;
    setCheckoutModal(null);
    billFromBooking(updated);
  };

  // Extend an in-house guest's stay by pushing the check-out date later. Saved
  // without force so the server still blocks a clash with another booking.
  const confirmExtend = async (b, newCheckOut) => {
    try {
      await saveBooking({ ...b, checkOut: newCheckOut });
      await load();
      setExtendModal(null);
      toast('Stay extended', 'success');
    } catch {
      toast('Could not extend — the room is booked for those dates', 'error');
    }
  };

  const doCheckOutOnly = async (b) => { if (await persistBooking({ ...b, status: 'checked-out', checkedOutAt: new Date().toISOString() })) toast('Checked out', 'success'); };

  const removeBooking = async (b, label = 'Booking') => {
    if (!window.confirm(`Remove this ${label.toLowerCase()}?`)) return;
    try { await deleteBooking(b.id); await load(); toast(`${label} removed`, 'info'); } catch { toast('Delete failed', 'error'); }
  };

  // Release a whole event at once — frees every room/venue held across all of
  // its day-blocks in one go (the per-day "Remove day" only frees that date).
  // The event is ARCHIVED (status 'released'), not deleted: it keeps no rooms
  // but stays in the Events tab's "Past" filter as a record.
  const releaseEvent = async (days, evName) => {
    if (!days.length) return;
    const rooms = new Set(days.flatMap((d) => d.roomIds || []));
    if (!window.confirm(`Release the entire event "${evName}"?\n\nThis frees all ${days.length} day${days.length > 1 ? 's' : ''} and every room/venue held for it (${rooms.size} in total). The event is kept as history under the "Past" filter.`)) return;
    try {
      const at = new Date().toISOString();
      await Promise.all(days.map((d) => saveBooking({ ...d, status: 'released', releasedAt: at }, { force: true })));
      await load();
      setEventDetail(null);
      toast(`Event "${evName}" released — kept in history`, 'info');
    } catch { toast('Release failed', 'error'); }
  };

  // Cancel (undo) a check-in or reservation — frees the room, no bill; it is
  // kept in History marked as cancelled rather than deleted.
  const cancelBooking = async (b, label = 'booking') => {
    if (!window.confirm(`Cancel this ${label}? The room is freed and no bill is made (it stays in History as cancelled).`)) return;
    if (await persistBooking({ ...b, status: 'cancelled', cancelledAt: new Date().toISOString() })) toast('Cancelled', 'info');
  };

  const removeRoom = async (room) => {
    const active = bookings.filter((b) => isActive(b) && (b.roomIds || []).includes(room.id));
    if (active.length) { toast(`Can't delete ${room.number} — it has ${active.length} active booking/block. Check out or cancel them first.`, 'error'); return; }
    if (!window.confirm(`Delete room ${room.number}?`)) return;
    try { await deleteRoom(room.id); await load(); toast('Room deleted', 'info'); } catch { toast('Delete failed', 'error'); }
  };

  // Today strip
  const arrivals = bookings.filter((b) => isActive(b) && b.kind !== 'block' && b.status === 'reserved' && b.checkIn === today);
  const departures = bookings.filter((b) => b.kind !== 'block' && b.status === 'checked-in' && b.checkOut === today);
  const reservations = bookings.filter((b) => isActive(b) && b.kind !== 'block' && b.status !== 'checked-in').sort((a, b) => (a.checkIn || '').localeCompare(b.checkIn || ''));
  // Blocks for the Events tab include RELEASED ones (archived history), but not
  // cancelled. The board itself uses isActive (released excluded), so released
  // events hold no rooms — they only live on as a record here.
  const blocks = bookings.filter((b) => b.kind === 'block' && b.status !== 'cancelled').sort((a, b) => (a.checkIn || '').localeCompare(b.checkIn || ''));
  // Group blocks into events (same name), with span + distinct room count.
  const eventGroups = Object.values(blocks.reduce((acc, b) => {
    const key = eventKey(b);
    (acc[key] = acc[key] || { key, name: (b.eventName || 'Event').trim(), eventId: b.eventId, items: [] }).items.push(b);
    return acc;
  }, {})).map((g) => {
    const items = [...g.items].sort((a, b) => (a.checkIn || '').localeCompare(b.checkIn || ''));
    const split = splitSpaces([...new Set(items.flatMap((b) => b.roomIds || []))]);
    // roomCount = distinct physical rooms across the event. roomNights = the
    // day-wise total: each block's rooms × its nights (checkIn→checkOut), added
    // up — the real occupancy figure (e.g. 14 rooms × 6 nights = 84, not 14).
    const roomNights = items.reduce((s, b) => s + splitSpaces(b.roomIds).rooms.length * Math.max(1, nightsBetween(b.checkIn, b.checkOut)), 0);
    const released = items.every((b) => b.status === 'released');
    return { ...g, items, released, from: items[0].checkIn, to: items[items.length - 1].checkOut, roomCount: split.rooms.length, roomNights, venueCount: split.venues.length, notes: items[0].notes };
  }).sort((a, c) => (a.from || '').localeCompare(c.from || ''));
  // Upcoming = still active and not finished; Past = released OR already ended.
  const filteredEvents = eventGroups
    .filter((g) => !blockSearch.trim() || g.name.toLowerCase().includes(blockSearch.trim().toLowerCase()))
    .filter((g) => blockFilter === 'all' || (blockFilter === 'upcoming' ? (!g.released && g.to >= today) : (g.released || g.to < today)));
  const history = bookings.filter((b) => b.kind !== 'block' && (b.status === 'checked-out' || b.status === 'cancelled'))
    .sort((a, b) => (b.checkedOutAt || b.checkOut || '').localeCompare(a.checkedOutAt || a.checkOut || ''));

  const guestRooms = rooms.filter((r) => !r.isHall);
  const occupiedCount = guestRooms.filter((r) => roomStatus(r).key === 'occupied').length;

  // Board is grouped by floor in this order, then any others.
  const FLOOR_ORDER = ['Ground', 'First', 'Second', 'Outdoor'];
  const byNumber = (a, b) => String(a.number).localeCompare(String(b.number), undefined, { numeric: true });
  const floorsPresent = [...new Set(rooms.map((r) => r.floor || 'Other'))];
  const orderedFloors = [...FLOOR_ORDER.filter((f) => floorsPresent.includes(f)), ...floorsPresent.filter((f) => !FLOOR_ORDER.includes(f))];

  const btnSm = { fontSize: '0.74rem', padding: '0.3rem 0.6rem' };
  const btnSq = { fontSize: '0.74rem', padding: '0.3rem 0.5rem' };
  const chipBase = { display: 'inline-block', marginTop: 3, fontSize: '0.68rem', fontWeight: 700, padding: '1px 6px', borderRadius: 999 };
  // One booking inside a room card: its label/dates, a status chip when the
  // room holds more than one booking today, a departing/overstay/arriving chip,
  // and the actions for that booking.
  const bookingRow = (room, b, idx, multi) => {
    const st = bookingStatus(b);
    const isBlock = b.kind === 'block';
    const miniLabel = st.key === 'occupied' ? 'In house' : st.key === 'reserved' ? 'Arriving' : 'Event';
    return (
      <div key={b.id} style={{ borderTop: multi && idx > 0 ? '1px dashed var(--border)' : 'none', paddingTop: multi && idx > 0 ? 7 : 0, display: 'flex', flexDirection: 'column', gap: 5 }}>
        <div style={{ fontSize: '0.8rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 6 }}>
            <span style={{ fontWeight: 600 }}>{isBlock ? `🎉 ${b.eventName || 'Event'}` : (b.guestName || 'Guest')}</span>
            {multi && <span style={{ fontSize: '0.62rem', fontWeight: 700, color: STATUS[st.key].color, textTransform: 'uppercase', letterSpacing: '0.03em', whiteSpace: 'nowrap' }}>{miniLabel}</span>}
          </div>
          <div style={{ color: 'var(--text-muted)', fontSize: '0.74rem' }}>{fmtDate(b.checkIn)} → {fmtDate(b.checkOut)}</div>
          {st.overdue ? (
            <span style={{ ...chipBase, color: '#dc2626', background: 'rgba(220,38,38,0.12)' }}>⚠ Overstay · due {fmtDate(b.checkOut)}</span>
          ) : st.departing ? (
            <span style={{ ...chipBase, color: '#d97706', background: 'rgba(217,119,6,0.12)' }}>→ Departing today</span>
          ) : st.arriving ? (
            <span style={{ ...chipBase, color: '#059669', background: 'rgba(5,150,105,0.12)' }}>↓ Arriving today</span>
          ) : null}
        </div>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {st.key === 'blocked' && <button className="btn btn-secondary" style={btnSm} onClick={() => removeBooking(b, 'Event block')}><X size={13} /> Release</button>}
          {st.key === 'reserved' && <>
            <button className="btn btn-primary" style={btnSm} onClick={() => doCheckIn(b)}><LogIn size={13} /> Check in</button>
            <button className="btn btn-secondary" style={btnSq} onClick={() => cancelBooking(b, 'reservation')} title="Cancel reservation"><Trash2 size={13} /></button>
          </>}
          {st.key === 'occupied' && <>
            <button className="btn btn-secondary" style={btnSm} onClick={() => setItemsModal(b)} title="Items issued to this room — collect back / chargeable"><Package size={13} /> Items{(b.roomItems || []).length ? ` (${(b.roomItems || []).length})` : ''}</button>
            <button className="btn btn-secondary" style={btnSm} onClick={() => setExtendModal(b)} title="Extend this stay — push the check-out date later"><CalendarPlus size={13} /> Extend</button>
            <button className="btn btn-primary" style={btnSm} onClick={() => billFromBooking(b)} title="Create the GST invoice for this stay (does not check out)"><ReceiptText size={13} /> Bill</button>
            <button className="btn btn-secondary" style={btnSq} onClick={() => doCheckOutOnly(b)} title="Check out — free the room"><LogOut size={13} /></button>
            <button className="btn btn-secondary" style={btnSq} onClick={() => cancelBooking(b, 'check-in')} title="Cancel this check-in (mistake) — frees the room, no bill"><Trash2 size={13} /></button>
          </>}
        </div>
      </div>
    );
  };

  const renderCard = (room) => {
    const hall = !!room.isHall;
    const here = roomBookingsToday(room.id);
    const primary = here[0] ? bookingStatus(here[0]) : { key: 'vacant' };
    const s = STATUS[primary.key];
    const multi = here.length > 1;
    return (
      <div key={room.id} className="glass-panel" style={{ padding: '0.85rem', borderLeft: `4px solid ${s.color}`, background: primary.key === 'vacant' ? undefined : s.bg, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 6 }}>
          <strong style={{ fontSize: hall ? '0.9rem' : '1.05rem' }}>{room.number}</strong>
          <span style={{ fontSize: '0.7rem', fontWeight: 700, color: s.color, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{s.label}{multi ? ` · ${here.length}` : ''}</span>
        </div>
        <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{hall ? '🏛 ' : ''}{room.type || 'Room'}{!hall && room.baseRate ? ` · ${formatCurrency(room.baseRate, currency)}/night` : ''}</div>
        {here.length === 0 ? (
          <div style={{ display: 'flex', gap: 4, marginTop: 2, flexWrap: 'wrap' }}>
            {hall
              ? <button className="btn btn-primary" style={btnSm} onClick={() => setBlockModal({ preselect: [room.id] })}><CalendarDays size={13} /> Block</button>
              : <button className="btn btn-primary" style={btnSm} onClick={() => setBookingModal({ mode: 'checkin', roomId: room.id })}><LogIn size={13} /> Check in</button>}
          </div>
        ) : (
          here.map((b, i) => bookingRow(room, b, i, multi))
        )}
      </div>
    );
  };

  return (
    <div className="dashboard-container">
      <div className="page-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div>
            <h1 className="page-title">Front Desk</h1>
            <p className="page-subtitle">
              {guestRooms.length} rooms · {occupiedCount} occupied · {guestRooms.length - occupiedCount} available today
            </p>
          </div>
          <HelpButton title="Front Desk — how to use" doc="products">
            <ul style={{ paddingLeft: '1.1rem', margin: 0 }}>
              <li><strong>Rooms</strong> tab: add your rooms once (number, type, tariff).</li>
              <li><strong>Board</strong>: each room shows Vacant / Occupied / Reserved / Blocked for today. Check in and out from here.</li>
              <li><strong>Check out</strong> frees the room and opens a pre-filled GST invoice (nights × tariff).</li>
              <li><strong>Reservations</strong>: future bookings; mark them checked-in on arrival.</li>
              <li><strong>Block for event</strong>: hold several rooms for a date range (wedding, conference).</li>
            </ul>
          </HelpButton>
        </div>
        <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
          <button className="btn btn-secondary" onClick={() => setBlockModal(true)}><CalendarDays size={16} /> Block for event</button>
          <button className="btn btn-secondary" onClick={() => setBookingModal({ mode: 'reserve' })}><Plus size={16} /> New reservation</button>
          <button className="btn btn-primary" onClick={() => setBookingModal({ mode: 'checkin' })}><LogIn size={16} /> Check in</button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-2" style={{ marginBottom: '1rem', flexWrap: 'wrap' }}>
        {[['board', 'Board'], ['reservations', `Reservations${reservations.length ? ` (${reservations.length})` : ''}`], ['blocks', `Events${eventGroups.filter((g) => !g.released).length ? ` (${eventGroups.filter((g) => !g.released).length})` : ''}`], ['history', `History${history.length ? ` (${history.length})` : ''}`], ['rooms', 'Rooms']].map(([k, label]) => (
          <button key={k} className={`btn ${tab === k ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>

      {loading ? (
        <div className="glass-panel" style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)' }}>Loading…</div>
      ) : tab === 'board' ? (
        <>
          {(arrivals.length > 0 || departures.length > 0) && (
            <div className="glass-panel" style={{ padding: '0.75rem 1rem', marginBottom: '1rem', display: 'flex', gap: '1.5rem', flexWrap: 'wrap', fontSize: '0.85rem' }}>
              <span><strong style={{ color: STATUS.reserved.color }}>Arrivals today:</strong> {arrivals.length ? arrivals.map((a) => a.guestName).join(', ') : '—'}</span>
              <span><strong style={{ color: STATUS.occupied.color }}>Departures today:</strong> {departures.length ? departures.map((d) => d.guestName).join(', ') : '—'}</span>
            </div>
          )}
          {rooms.length === 0 ? (
            <div className="glass-panel empty-state"><BedDouble size={48} /><p>No rooms yet. Add your rooms to start.</p><button className="btn btn-primary" onClick={() => { setTab('rooms'); setRoomModal({}); }}><Plus size={18} /> Add Room</button></div>
          ) : (
            <>
              {orderedFloors.map((floor) => {
                const fr = rooms.filter((r) => (r.floor || 'Other') === floor).sort(byNumber);
                if (!fr.length) return null;
                return (
                  <div key={floor} style={{ marginBottom: '1.25rem' }}>
                    <h3 style={{ margin: '0 0 0.5rem', fontSize: '0.82rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      {floor === 'Other' ? 'Other' : `${floor} Floor`} · {fr.length}
                    </h3>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: '0.75rem' }}>
                      {fr.map((room) => renderCard(room))}
                    </div>
                  </div>
                );
              })}
            </>
          )}
        </>
      ) : tab === 'reservations' ? (
        <div className="glass-panel" style={{ padding: 0 }}>
          {reservations.length === 0 ? (
            <div className="empty-state"><CalendarDays size={48} /><p>No upcoming reservations.</p><button className="btn btn-primary" onClick={() => setBookingModal({ mode: 'reserve' })}><Plus size={18} /> New reservation</button></div>
          ) : (
            <div className="table-scroll"><table className="data-table"><thead><tr><th>Guest</th><th>Room</th><th>Check-in</th><th>Check-out</th><th>Nights</th><th>Status</th><th className="col-center">Actions</th></tr></thead>
              <tbody>{reservations.map((b) => (
                <tr key={b.id} onClick={() => setStayDetail(b)} style={{ cursor: 'pointer' }} title="View reservation details">
                  <td className="font-medium">{b.guestName}{b.guestPhone ? <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>{b.guestPhone}</div> : null}</td>
                  <td>{(b.roomIds || []).map((id) => roomById(id)?.number || '?').join(', ')}</td>
                  <td>{fmtDate(b.checkIn)}</td>
                  <td>{fmtDate(b.checkOut)}</td>
                  <td>{nightsBetween(b.checkIn, b.checkOut)}</td>
                  <td><span style={{ color: STATUS.reserved.color, fontWeight: 600, fontSize: '0.8rem' }}>Reserved</span></td>
                  <td><div className="table-actions" style={{ justifyContent: 'center' }}>
                    <button className="btn btn-primary" style={{ fontSize: '0.74rem', padding: '0.3rem 0.6rem' }} onClick={(e) => { e.stopPropagation(); doCheckIn(b); }}><LogIn size={13} /> Check in</button>
                    <button className="icon-btn" title="Edit" onClick={(e) => { e.stopPropagation(); setBookingModal({ mode: 'reserve', booking: b }); }}><Pencil size={14} /></button>
                    <button className="icon-btn icon-btn-red" title="Cancel" onClick={(e) => { e.stopPropagation(); removeBooking(b, 'Reservation'); }}><Trash2 size={14} /></button>
                  </div></td>
                </tr>
              ))}</tbody></table></div>
          )}
        </div>
      ) : tab === 'blocks' ? (
        <div>
          {blocks.length === 0 ? (
            <div className="glass-panel empty-state"><CalendarDays size={48} /><p>No event blocks. Hold rooms for a wedding, conference, etc.</p><button className="btn btn-primary" onClick={() => setBlockModal(true)}><Plus size={18} /> Block for event</button></div>
          ) : (<>
            <div className="glass-panel" style={{ padding: '0.6rem 0.85rem', marginBottom: '0.75rem', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <input type="text" className="form-input" style={{ flex: 1, minWidth: 180 }} placeholder="Search events by name…" value={blockSearch} onChange={(e) => setBlockSearch(e.target.value)} />
              <select className="form-input" style={{ width: 'auto' }} value={blockFilter} onChange={(e) => setBlockFilter(e.target.value)}>
                <option value="all">All</option>
                <option value="upcoming">Upcoming</option>
                <option value="past">Past</option>
              </select>
            </div>
            {filteredEvents.length === 0 ? (
              <div className="glass-panel empty-state"><CalendarDays size={40} /><p>No events match.</p></div>
            ) : filteredEvents.map((g) => (
              <button key={g.key} type="button" className="glass-panel" onClick={() => setEventDetail(g.key)}
                style={{ width: '100%', textAlign: 'left', cursor: 'pointer', padding: '0.85rem 1rem', marginBottom: '0.6rem', border: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <div style={{ minWidth: 0 }}>
                  <strong style={{ fontSize: '0.95rem' }}>🎉 {g.name}</strong>
                  {g.released ? (
                    <span style={{ fontSize: '0.64rem', fontWeight: 700, color: 'var(--text-muted)', background: 'rgba(0,0,0,0.06)', padding: '1px 6px', borderRadius: 999, marginLeft: 6, textTransform: 'uppercase', letterSpacing: '0.03em' }}>Released</span>
                  ) : g.to < today ? (
                    <span style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginLeft: 6 }}>(past)</span>
                  ) : null}
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>
                    {fmtDate(g.from)}{g.to !== g.from ? ` – ${fmtDate(g.to)}` : ''} · {g.items.length} day{g.items.length > 1 ? 's' : ''} · {g.roomCount} room{g.roomCount !== 1 ? 's' : ''} · {g.roomNights} room-night{g.roomNights !== 1 ? 's' : ''}{g.venueCount > 0 ? ` · ${g.venueCount} venue${g.venueCount !== 1 ? 's' : ''}` : ''}
                  </div>
                </div>
                <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>View ›</span>
              </button>
            ))}
          </>)}
        </div>
      ) : tab === 'history' ? (
        <div className="glass-panel" style={{ padding: 0 }}>
          {history.length === 0 ? (
            <div className="empty-state"><CalendarDays size={48} /><p>No past stays yet. Checked-out guests will appear here.</p></div>
          ) : (
            <div className="table-scroll"><table className="data-table"><thead><tr><th>Guest</th><th>Room</th><th>Check-in</th><th>Check-out</th><th>Nights</th><th>Status</th><th className="col-center">Bill</th></tr></thead>
              <tbody>{history.map((b) => (
                <tr key={b.id} onClick={() => setStayDetail(b)} style={{ cursor: 'pointer' }} title="View stay details">
                  <td className="font-medium">{b.guestName || '—'}{b.guestPhone ? <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>{b.guestPhone}</div> : null}</td>
                  <td>{(b.roomIds || []).map((id) => roomById(id)?.number || '?').join(', ')}</td>
                  <td>{fmtDate(b.checkIn)}</td>
                  <td>{fmtDate(b.checkOut)}</td>
                  <td>{nightsBetween(b.checkIn, b.checkOut)}</td>
                  <td><span style={{ fontWeight: 600, fontSize: '0.8rem', color: b.status === 'cancelled' ? 'var(--text-muted)' : STATUS.occupied.color }}>{b.status === 'cancelled' ? 'Cancelled' : 'Checked out'}</span></td>
                  <td style={{ textAlign: 'center' }}>{b.status === 'checked-out' && (
                    <button className="btn btn-secondary" style={{ fontSize: '0.74rem', padding: '0.3rem 0.6rem' }} onClick={(e) => { e.stopPropagation(); billFromBooking(b); }} title="Generate the GST invoice for this stay"><ReceiptText size={13} /> Bill</button>
                  )}</td>
                </tr>
              ))}</tbody></table></div>
          )}
        </div>
      ) : (
        /* Rooms setup */
        <div className="glass-panel" style={{ padding: 0 }}>
          <div className="table-header"><h3>Rooms</h3><button className="btn btn-primary" onClick={() => setRoomModal({})}><Plus size={16} /> Add Room</button></div>
          {rooms.length === 0 ? (
            <div className="empty-state"><BedDouble size={48} /><p>No rooms yet. Add your first room.</p></div>
          ) : (
            <div className="table-scroll"><table className="data-table"><thead><tr><th>Room No.</th><th>Type</th><th>Floor</th><th>Tariff / night</th><th className="col-center">Actions</th></tr></thead>
              <tbody>{rooms.map((room) => (
                <tr key={room.id}>
                  <td className="font-medium">{room.number}</td>
                  <td>{room.type || '-'}</td>
                  <td>{room.floor || '-'}</td>
                  <td>{room.baseRate ? formatCurrency(room.baseRate, currency) : '-'}</td>
                  <td><div className="table-actions" style={{ justifyContent: 'center' }}>
                    <button className="icon-btn icon-btn-blue" title="Edit" onClick={() => setRoomModal(room)}><Pencil size={14} /></button>
                    <button className="icon-btn icon-btn-red" title="Delete" onClick={() => removeRoom(room)}><Trash2 size={14} /></button>
                  </div></td>
                </tr>
              ))}</tbody></table></div>
          )}
        </div>
      )}

      {roomModal && <RoomModal room={roomModal} onClose={() => setRoomModal(null)} onSaved={async () => { setRoomModal(null); await load(); }} />}
      {bookingModal && <BookingModal rooms={rooms} bookings={bookings} ctx={bookingModal} onClose={() => setBookingModal(null)} onSaved={async () => { setBookingModal(null); await load(); }} />}
      {blockModal && <BlockModal rooms={rooms} bookings={bookings} initialSelected={(blockModal && blockModal.preselect) || []} editBlock={(blockModal && blockModal.editBlock) || null} addEvent={(blockModal && blockModal.addEvent) || null} onClose={() => setBlockModal(false)} onSaved={async () => { setBlockModal(false); await load(); }} />}
      {itemsModal && <RoomItemsModal booking={itemsModal} rooms={rooms} currency={currency} onClose={() => setItemsModal(null)} onSave={(items, roomTax) => saveRoomItems(itemsModal, items, roomTax)} />}
      {checkoutModal && <CheckoutModal booking={checkoutModal} rooms={rooms} currency={currency} onCancel={() => setCheckoutModal(null)} onConfirm={(date) => confirmCheckout(checkoutModal, date)} />}
      {extendModal && <ExtendModal booking={extendModal} rooms={rooms} currency={currency} onCancel={() => setExtendModal(null)} onConfirm={(date) => confirmExtend(extendModal, date)} />}
      {stayDetail && <StayDetailModal booking={stayDetail} rooms={rooms} currency={currency} onClose={() => setStayDetail(null)} onBill={(b) => { billFromBooking(b); setStayDetail(null); }} />}
      {eventDetail && (() => {
        const days = blocks.filter((b) => eventKey(b) === eventDetail).sort((a, b) => (a.checkIn || '').localeCompare(b.checkIn || ''));
        const evName = days[0]?.eventName || 'Event';
        const released = days.length > 0 && days.every((b) => b.status === 'released');
        return (
          <div className="modal-overlay" onClick={() => setEventDetail(null)}>
            <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 580 }}>
              <div className="flex justify-between items-center mb-4">
                <h3 className="section-title" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>🎉 {evName}
                  {released && <span style={{ fontSize: '0.62rem', fontWeight: 700, color: 'var(--text-muted)', background: 'rgba(0,0,0,0.06)', padding: '2px 7px', borderRadius: 999, textTransform: 'uppercase', letterSpacing: '0.03em' }}>Released</span>}
                </h3>
                <button className="icon-btn" onClick={() => setEventDetail(null)}><X size={18} /></button>
              </div>
              {released && <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '0 0 0.6rem' }}>This event has been released — its rooms are free. Kept here as a record.</p>}
              {days.length === 0 ? (
                <p style={{ color: 'var(--text-muted)' }}>No days left for this event.</p>
              ) : (<>
                {days[0].notes && <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', margin: '0 0 0.5rem' }}>{days[0].notes}</p>}
                {(() => {
                  const distinctRooms = splitSpaces([...new Set(days.flatMap((b) => b.roomIds || []))]).rooms.length;
                  const roomNights = days.reduce((s, b) => s + splitSpaces(b.roomIds).rooms.length * Math.max(1, nightsBetween(b.checkIn, b.checkOut)), 0);
                  return (
                    <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', margin: '0 0 0.6rem' }}>
                      {days.length} day{days.length > 1 ? 's' : ''} · {distinctRooms} room{distinctRooms !== 1 ? 's' : ''} · <strong style={{ color: 'var(--text)' }}>{roomNights} room-night{roomNights !== 1 ? 's' : ''}</strong>
                    </p>
                  );
                })()}
                <EventBilling days={days} receipts={receipts} currency={currency}
                  onSaved={load}
                  onCreateReceipt={(ref, name, bal) => { receiptForEvent(ref, name, bal); setEventDetail(null); }}
                  onCreateInvoice={(d, name, total) => { billFromEvent(d, name, total); setEventDetail(null); }} />
                {days.map((b) => (
                  <div key={b.id} style={{ padding: '0.6rem 0', borderTop: '1px solid var(--border)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <strong style={{ fontSize: '0.88rem' }}>{fmtDate(b.checkIn)}{b.checkOut !== b.checkIn ? ` – ${fmtDate(b.checkOut)}` : ''}</strong>
                      {!released && (
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button className="btn btn-secondary" style={{ fontSize: '0.74rem', padding: '0.25rem 0.6rem' }} onClick={() => { setBlockModal({ editBlock: b }); setEventDetail(null); }}><Pencil size={13} /> Edit</button>
                          <button className="btn btn-secondary" style={{ fontSize: '0.74rem', padding: '0.25rem 0.6rem' }} onClick={() => removeBooking(b, 'Event block')}><Trash2 size={13} /> Remove day</button>
                        </div>
                      )}
                    </div>
                    {(() => {
                      const s = splitSpaces(b.roomIds);
                      return (
                        <div style={{ fontSize: '0.82rem', marginTop: 4 }}>
                          <div><span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>Rooms ({s.rooms.length}):</span> {s.rooms.join(', ') || '—'}</div>
                          {s.venues.length > 0 && <div style={{ marginTop: 2 }}><span style={{ color: '#7c3aed', fontWeight: 600 }}>Venues ({s.venues.length}):</span> {s.venues.join(', ')}</div>}
                        </div>
                      );
                    })()}
                  </div>
                ))}
              </>)}
              <div className="flex justify-between items-center mt-4" style={{ gap: 8, flexWrap: 'wrap' }}>
                {days.length > 0 && !released ? (
                  <button className="btn btn-secondary" style={{ color: '#dc2626', borderColor: '#dc2626' }} onClick={() => releaseEvent(days, evName)} title="Free every room and venue held for this event"><X size={14} /> Release event</button>
                ) : <span />}
                <div className="flex gap-2">
                  {days.length > 0 && !released && (
                    <button className="btn btn-secondary" onClick={() => { setBlockModal({ addEvent: { eventId: days[0].eventId, eventName: evName } }); setEventDetail(null); }}><Plus size={14} /> Add day</button>
                  )}
                  <button className="btn btn-primary" onClick={() => setEventDetail(null)}>Done</button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

// ---------------- Room modal ----------------
function RoomModal({ room, onClose, onSaved }) {
  const [form, setForm] = useState({ number: room.number || '', type: room.type || '', floor: room.floor || '', baseRate: room.baseRate ?? '', notes: room.notes || '' });
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!String(form.number).trim()) { toast('Room number is required', 'warning'); return; }
    setSaving(true);
    try {
      await saveRoom({ ...room, number: String(form.number).trim(), type: form.type.trim(), floor: String(form.floor).trim(), baseRate: form.baseRate === '' ? 0 : parseFloat(form.baseRate), notes: form.notes.trim() });
      toast(room.id ? 'Room updated' : 'Room added', 'success'); onSaved();
    } catch { toast('Save failed', 'error'); setSaving(false); }
  };
  return (
    <div className="modal-overlay"><div className="modal-content" style={{ maxWidth: 460 }}>
      <div className="flex justify-between items-center mb-4"><h3 className="section-title" style={{ margin: 0 }}>{room.id ? 'Edit Room' : 'Add Room'}</h3><button className="icon-btn" onClick={onClose}><X size={18} /></button></div>
      <div className="grid grid-cols-2 gap-4">
        <div className="form-group"><label className="form-label">Room No. *</label><input className="form-input" value={form.number} onChange={(e) => setForm({ ...form, number: e.target.value })} placeholder="e.g. 101" /></div>
        <div className="form-group"><label className="form-label">Type</label><input className="form-input" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })} placeholder="e.g. Deluxe, Suite" /></div>
        <div className="form-group"><label className="form-label">Floor</label><input className="form-input" value={form.floor} onChange={(e) => setForm({ ...form, floor: e.target.value })} placeholder="e.g. 1" /></div>
        <div className="form-group"><label className="form-label">Tariff / night (₹)</label><input type="number" className="form-input" value={form.baseRate} onChange={(e) => setForm({ ...form, baseRate: e.target.value })} placeholder="0.00" min="0" step="any" /></div>
        <div className="form-group full-width"><label className="form-label">Notes</label><input className="form-input" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="e.g. sea-facing, non-smoking" /></div>
      </div>
      <div className="flex gap-2 justify-end mt-4"><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save} disabled={saving}>{room.id ? 'Update' : 'Save'}</button></div>
    </div></div>
  );
}

// ---------------- Booking modal (reserve / check-in) ----------------
function BookingModal({ rooms, bookings, ctx, onClose, onSaved }) {
  const b = ctx.booking || {};
  const today = localToday();
  const [form, setForm] = useState({
    guestName: b.guestName || '', guestPhone: b.guestPhone || '', companyName: b.companyName || '', guestGstin: b.guestGstin || '', address: b.address || '',
    roomId: ctx.roomId || (b.roomIds && b.roomIds[0]) || '',
    checkIn: b.checkIn || today, checkOut: b.checkOut || isoAddDays(today, 1),
    ratePerNight: b.ratePerNight ?? '', guests: b.guests || '', advance: b.advance ?? '', notes: b.notes || '',
  });
  const [saving, setSaving] = useState(false);
  const reserve = ctx.mode === 'reserve';

  // Guest autocomplete from the saved guests (same list as the invoice form).
  const [clients, setClients] = useState([]);
  const [showGuestSuggest, setShowGuestSuggest] = useState(false);
  useEffect(() => { getAllClients().then(setClients).catch(() => {}); }, []);
  const guestMatches = form.guestName.trim()
    ? clients.filter((c) => (c.name || '').toLowerCase().includes(form.guestName.trim().toLowerCase())).slice(0, 6)
    : [];
  const pickGuest = (c) => {
    setForm((f) => ({
      ...f,
      guestName: c.name || '',
      guestPhone: c.phone || f.guestPhone,
      companyName: c.companyName || f.companyName,
      guestGstin: c.gstin || f.guestGstin,
      address: c.address || f.address,
    }));
    setShowGuestSuggest(false);
  };

  // default rate from the chosen room
  useEffect(() => {
    if (form.roomId && (form.ratePerNight === '' || form.ratePerNight == null)) {
      const r = rooms.find((x) => x.id === form.roomId);
      if (r?.baseRate) setForm((f) => ({ ...f, ratePerNight: r.baseRate }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.roomId]);

  const nights = nightsBetween(form.checkIn, form.checkOut);
  const save = async () => {
    if (!form.guestName.trim()) { toast('Guest name is required', 'warning'); return; }
    if (!form.roomId) { toast('Pick a room', 'warning'); return; }
    if (nights <= 0) { toast('Check-out must be after check-in', 'warning'); return; }
    const bookingObj = {
      ...b, kind: 'stay', status: reserve ? 'reserved' : 'checked-in',
      roomIds: [form.roomId], guestName: form.guestName.trim(), guestPhone: form.guestPhone.trim(),
      companyName: form.companyName.trim(), guestGstin: form.guestGstin.trim().toUpperCase(), address: form.address.trim(),
      checkIn: form.checkIn, checkOut: form.checkOut,
      ratePerNight: form.ratePerNight === '' ? 0 : parseFloat(form.ratePerNight),
      guests: form.guests.trim(), advance: form.advance === '' ? 0 : parseFloat(form.advance), notes: form.notes.trim(),
      ...(reserve ? {} : { checkedInAt: b.checkedInAt || new Date().toISOString() }),
    };
    setSaving(true);
    try {
      const ok = await saveWithOverride(bookingObj);
      if (!ok) { setSaving(false); return; }
      // Grow the guest directory so repeat guests autocomplete next time.
      const known = clients.some((c) => (c.name || '').trim().toLowerCase() === form.guestName.trim().toLowerCase());
      if (!known) {
        try { await saveClient({ name: form.guestName.trim(), phone: form.guestPhone.trim(), companyName: form.companyName.trim(), gstin: form.guestGstin.trim().toUpperCase(), address: form.address.trim(), country: 'India' }); } catch { /* non-blocking */ }
      }
      toast(reserve ? 'Reservation saved' : `${form.guestName.trim()} checked in`, 'success'); onSaved();
    } catch { toast('Save failed', 'error'); setSaving(false); }
  };

  return (
    <div className="modal-overlay"><div className="modal-content" style={{ maxWidth: 520 }}>
      <div className="flex justify-between items-center mb-4"><h3 className="section-title" style={{ margin: 0 }}>{reserve ? (b.id ? 'Edit reservation' : 'New reservation') : 'Check in guest'}</h3><button className="icon-btn" onClick={onClose}><X size={18} /></button></div>
      <div className="grid grid-cols-2 gap-4">
        <div className="form-group" style={{ position: 'relative' }}>
          <label className="form-label">Guest name *</label>
          <input className="form-input" value={form.guestName} autoComplete="off"
            onChange={(e) => { setForm({ ...form, guestName: e.target.value }); setShowGuestSuggest(true); }}
            onFocus={() => setShowGuestSuggest(true)}
            onBlur={() => setTimeout(() => setShowGuestSuggest(false), 150)}
            placeholder="Type to search saved guests or add new" />
          {showGuestSuggest && guestMatches.length > 0 && (
            <div className="client-suggestions">
              {guestMatches.map((c) => (
                <button type="button" key={c.id} className="client-suggestion-item" onMouseDown={() => pickGuest(c)}>
                  <div className="client-suggestion-main">
                    <strong>{c.name}</strong>
                    {(c.companyName || c.phone) && <small className="client-suggestion-addr">{c.companyName || c.phone}</small>}
                  </div>
                  <span>{c.phone || ''}{c.gstin ? ` · ${c.gstin}` : ''}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="form-group"><label className="form-label">Phone</label><input className="form-input" value={form.guestPhone} onChange={(e) => setForm({ ...form, guestPhone: e.target.value })} placeholder="+91 …" /></div>
        <div className="form-group"><label className="form-label">Company (optional)</label><input className="form-input" value={form.companyName} onChange={(e) => setForm({ ...form, companyName: e.target.value })} placeholder="For corporate bookings" /></div>
        <div className="form-group"><label className="form-label">GSTIN (optional)</label><input className="form-input" value={form.guestGstin} onChange={(e) => setForm({ ...form, guestGstin: e.target.value.toUpperCase() })} maxLength={15} /></div>
        <div className="form-group full-width"><label className="form-label">Address</label><input className="form-input" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} placeholder="Guest address / city (prints on the bill)" /></div>
        <div className="form-group"><label className="form-label">Room *</label>
          <select className="form-input" value={form.roomId} onChange={(e) => setForm({ ...form, roomId: e.target.value, ratePerNight: '' })}>
            <option value="">Select room</option>
            {rooms.filter((r) => !r.isHall).map((r) => <option key={r.id} value={r.id}>{r.number}{r.type ? ` — ${r.type}` : ''}</option>)}
          </select>
        </div>
        <div className="form-group"><label className="form-label">Guests (pax)</label><input className="form-input" value={form.guests} onChange={(e) => setForm({ ...form, guests: e.target.value })} placeholder="e.g. 2 adults" /></div>
        <div className="form-group"><label className="form-label">Check-in *</label><input type="date" className="form-input" value={form.checkIn} onChange={(e) => setForm({ ...form, checkIn: e.target.value })} /></div>
        <div className="form-group"><label className="form-label">Check-out *</label><input type="date" className="form-input" value={form.checkOut} onChange={(e) => setForm({ ...form, checkOut: e.target.value })} /></div>
        <div className="form-group"><label className="form-label">Tariff / night (₹)</label><input type="number" className="form-input" value={form.ratePerNight} onChange={(e) => setForm({ ...form, ratePerNight: e.target.value })} placeholder="0.00" min="0" step="any" /></div>
        <div className="form-group"><label className="form-label">Advance paid (₹)</label><input type="number" className="form-input" value={form.advance} onChange={(e) => setForm({ ...form, advance: e.target.value })} placeholder="0.00" min="0" step="any" /></div>
        <div className="form-group full-width"><label className="form-label">Notes</label><input className="form-input" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="Special requests, ID, etc." /></div>
      </div>
      <div style={{ marginTop: '0.5rem', fontSize: '0.8rem', color: 'var(--text-muted)' }}>{nights > 0 ? `${nights} night${nights > 1 ? 's' : ''}` : 'Set valid dates'}</div>
      <div className="flex gap-2 justify-end mt-4"><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save} disabled={saving}>{reserve ? 'Save reservation' : 'Check in'}</button></div>
    </div></div>
  );
}

// ---------------- Event-block modal (bulk) ----------------
function BlockModal({ rooms, bookings = [], initialSelected = [], editBlock = null, addEvent = null, onClose, onSaved }) {
  const today = localToday();
  const [form, setForm] = useState({
    eventName: editBlock?.eventName || addEvent?.eventName || '',
    checkIn: editBlock?.checkIn || today,
    checkOut: editBlock?.checkOut || isoAddDays(today, 1),
    notes: editBlock?.notes || '',
  });
  const [selected, setSelected] = useState(() => new Set(editBlock?.roomIds || initialSelected));
  const [saving, setSaving] = useState(false);
  const allSelected = selected.size === rooms.length && rooms.length > 0;
  const toggle = (id) => setSelected((prev) => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(rooms.map((r) => r.id)));
  const nights = nightsBetween(form.checkIn, form.checkOut);

  const save = async () => {
    if (!form.eventName.trim()) { toast('Event name is required', 'warning'); return; }
    if (selected.size === 0) { toast('Select at least one room', 'warning'); return; }
    if (!form.checkIn || !form.checkOut || form.checkOut < form.checkIn) { toast('Pick a valid date range', 'warning'); return; }
    setSaving(true);
    try {
      const eventId = editBlock ? editBlock.eventId : (addEvent ? addEvent.eventId : 'evt_' + Date.now());
      const ok = await saveWithOverride({ ...(editBlock || {}), kind: 'block', status: 'reserved', eventId, eventName: form.eventName.trim(), roomIds: [...selected], checkIn: form.checkIn, checkOut: form.checkOut, notes: form.notes.trim() });
      if (!ok) { setSaving(false); return; }
      toast(editBlock ? `Updated "${form.eventName.trim()}"` : `Blocked ${selected.size} room${selected.size > 1 ? 's' : ''} for ${form.eventName.trim()}`, 'success'); onSaved();
    } catch { toast('Save failed', 'error'); setSaving(false); }
  };

  return (
    <div className="modal-overlay"><div className="modal-content" style={{ maxWidth: 560 }}>
      <div className="flex justify-between items-center mb-4"><h3 className="section-title" style={{ margin: 0 }}>{editBlock ? 'Edit event block' : addEvent ? `Add a day to ${addEvent.eventName}` : 'Block rooms for an event'}</h3><button className="icon-btn" onClick={onClose}><X size={18} /></button></div>
      <div className="grid grid-cols-2 gap-4">
        <div className="form-group full-width"><label className="form-label">Event name *</label><input className="form-input" value={form.eventName} readOnly={!!addEvent} style={addEvent ? { opacity: 0.7, cursor: 'not-allowed' } : undefined} onChange={(e) => setForm({ ...form, eventName: e.target.value })} placeholder="e.g. Sharma Wedding, Corporate Conference" /></div>
        <div className="form-group"><label className="form-label">From *</label><input type="date" className="form-input" value={form.checkIn} onChange={(e) => setForm({ ...form, checkIn: e.target.value })} /></div>
        <div className="form-group"><label className="form-label">To *</label><input type="date" className="form-input" value={form.checkOut} onChange={(e) => setForm({ ...form, checkOut: e.target.value })} /></div>
        <div className="form-group full-width"><label className="form-label">Notes</label><input className="form-input" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="Contact, catering, etc." /></div>
      </div>
      <div style={{ marginTop: '0.5rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
          <label className="form-label" style={{ margin: 0 }}>Rooms to block ({selected.size} selected)</label>
          <button className="btn btn-secondary" style={{ fontSize: '0.74rem', padding: '0.25rem 0.6rem' }} onClick={toggleAll}>{allSelected ? 'Clear all' : 'Select all'}</button>
        </div>
        {rooms.length === 0 ? <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Add rooms first.</p> : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(110px, 1fr))', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
            {rooms.map((r) => (
              <label key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem', padding: '0.3rem 0.4rem', border: '1px solid var(--border)', borderRadius: 6, cursor: 'pointer', background: selected.has(r.id) ? 'var(--primary-light)' : 'transparent' }}>
                <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} style={{ accentColor: 'var(--primary)' }} />
                {r.number}
              </label>
            ))}
          </div>
        )}
      </div>
      <div style={{ marginTop: '0.5rem', fontSize: '0.8rem', color: 'var(--text-muted)' }}>{(form.checkIn && form.checkOut && form.checkOut >= form.checkIn) ? `${nights + 1} day${nights + 1 > 1 ? 's' : ''} blocked` : 'Pick a valid date range'}</div>
      <div className="flex gap-2 justify-end mt-4"><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save} disabled={saving}>{editBlock ? 'Save changes' : addEvent ? 'Add day' : 'Block rooms'}</button></div>
    </div></div>
  );
}

// Event billing summary shown inside the event-detail modal: the agreed total
// (editable, written to every day-block of the event), the advance already
// received (sum of receipts linked to this event), the balance due, and quick
// actions to raise a receipt or an invoice for the event.
function EventBilling({ days, receipts, currency, onSaved, onCreateReceipt, onCreateInvoice }) {
  const first = days[0] || {};
  const evId = first.eventId || '';
  const evKey = eventKey(first);
  const evName = (first.eventName || 'Event').trim();
  const stored = Number(days.find((d) => d.eventTotal != null && d.eventTotal !== '')?.eventTotal || 0);
  const [draft, setDraft] = useState(stored ? String(stored) : '');
  const [saving, setSaving] = useState(false);

  const keys = evId ? [evKey, evId] : [evKey];
  const advance = (receipts || [])
    .filter((r) => r && r.eventId && keys.includes(r.eventId))
    .reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const total = Number(draft) || 0;
  const balance = total - advance;
  const dirty = (Number(draft) || 0) !== stored;

  const saveTotal = async () => {
    setSaving(true);
    try {
      for (const b of days) await saveBooking({ ...b, eventTotal: Number(draft) || 0 }, { force: true });
      toast('Event total saved', 'success');
      await onSaved();
    } catch { toast('Could not save the total', 'error'); }
    setSaving(false);
  };

  const row = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 };
  return (
    <div style={{ background: 'var(--bg-subtle, rgba(148,163,184,0.08))', border: '1px solid var(--border)', borderRadius: 10, padding: '0.8rem 0.9rem', margin: '0 0 0.85rem' }}>
      <div style={{ ...row, flexWrap: 'wrap' }}>
        <label className="form-label" style={{ margin: 0 }}>Event total</label>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="number" min="0" step="0.01" className="form-input" style={{ width: 140, textAlign: 'right' }}
            value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="0" />
          <button className="btn btn-secondary" style={{ fontSize: '0.78rem' }} onClick={saveTotal} disabled={saving || !dirty}>Save</button>
        </div>
      </div>
      <div style={{ ...row, fontSize: '0.82rem', marginTop: 10 }}>
        <span style={{ color: 'var(--text-muted)' }}>Advance received</span>
        <span style={{ fontWeight: 600, color: '#059669' }}>{formatCurrency(advance, currency)}</span>
      </div>
      <div style={{ ...row, fontSize: '0.92rem', marginTop: 6, paddingTop: 7, borderTop: '1px solid var(--border)' }}>
        <span style={{ fontWeight: 700 }}>Balance due</span>
        <span style={{ fontWeight: 700, color: balance > 0 ? '#dc2626' : '#059669' }}>{formatCurrency(balance, currency)}</span>
      </div>
      <div style={{ display: 'flex', gap: 6, marginTop: 11 }}>
        <button className="btn btn-secondary" style={{ flex: 1, fontSize: '0.8rem' }} onClick={() => onCreateReceipt(evId || evKey, evName, balance)}><ReceiptText size={14} /> Create receipt</button>
        <button className="btn btn-primary" style={{ flex: 1, fontSize: '0.8rem' }} onClick={() => onCreateInvoice(days, evName, total)}><ReceiptText size={14} /> Create invoice</button>
      </div>
    </div>
  );
}

// ---------------- Room items modal ----------------
// Track what has been issued to an occupied room: amenities to collect back
// (towel, AC remote…) and chargeable extras (dinner, water, cold drinks…).
// Chargeable items flow onto the GST invoice at "Checkout & bill".
const RETURN_PRESETS = ['Towel', 'AC remote', 'TV remote', 'Geyser remote', 'Bedsheet', 'Blanket', 'Pillow', 'Hair dryer', 'Bucket & mug', 'Key / Keycard'];
const CHARGE_PRESETS = ['Dinner', 'Lunch', 'Breakfast', 'Tea / Coffee', 'Water bottle', 'Cold drink', 'Snacks', 'Laundry', 'Extra bed'];
const TAX_OPTIONS = [0, 5, 12, 18, 28];

function RoomItemsModal({ booking, rooms, currency, onClose, onSave }) {
  const roomObjs = (booking.roomIds || []).map((id) => rooms.find((r) => r.id === id)).filter(Boolean);
  const roomNos = roomObjs.map((r) => r.number).filter(Boolean).join(', ');
  const roomType = roomObjs.map((r) => r.type).filter(Boolean).join(', ');
  // Stay summary — what the room was given for and for how long. Mirrors how
  // billFromBooking computes room charges (per room: nights × rate), so the
  // figure shown here matches the invoice.
  const stayNights = nightsBetween(booking.checkIn, booking.checkOut) || 1;
  const roomCharge = roomObjs.length
    ? roomObjs.reduce((s, r) => s + stayNights * Number(booking.ratePerNight || r.baseRate || 0), 0)
    : stayNights * Number(booking.ratePerNight || 0);
  const perNight = stayNights ? roomCharge / stayNights : 0;
  const advancePaid = Number(booking.advance) || 0;
  const [roomTaxPercent, setRoomTaxPercent] = useState(Number(booking.roomTaxPercent) || 0);
  const [items, setItems] = useState(() => (booking.roomItems || []).map((it) => ({
    id: it.id || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: it.name || '', qty: Number(it.qty) || 1,
    returnable: !!it.returnable,
    chargeable: !!it.chargeable, rate: it.rate ?? '', taxPercent: it.taxPercent ?? 0,
    returned: !!it.returned, hsn: it.hsn || '', unit: it.unit || 'Nos',
  })));
  const [saving, setSaving] = useState(false);

  const uid = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const add = (partial) => setItems((prev) => [...prev, { id: uid(), name: '', qty: 1, returnable: false, chargeable: false, rate: '', taxPercent: 0, returned: false, hsn: '', unit: 'Nos', ...partial }]);
  const patch = (id, p) => setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...p } : it)));
  const remove = (id) => setItems((prev) => prev.filter((it) => it.id !== id));

  const chargeTotal = items.filter((it) => it.chargeable).reduce((s, it) => s + (Number(it.qty) || 0) * (Number(it.rate) || 0), 0);
  const pendingReturns = items.filter((it) => it.returnable && !it.returned).length;
  // Estimated GST — room charges bill at the chosen room GST % (0 = none, as
  // billFromBooking does); each chargeable extra uses its own rate.
  // Balance = est. total − advance paid.
  const estGst = roomCharge * (roomTaxPercent / 100) + items.filter((it) => it.chargeable).reduce((s, it) => s + (Number(it.qty) || 0) * (Number(it.rate) || 0) * (Number(it.taxPercent) || 0) / 100, 0);
  const estTotal = roomCharge + chargeTotal + estGst;
  const balanceDue = estTotal - advancePaid;

  const save = async () => {
    const clean = items.filter((it) => String(it.name).trim()).map((it) => ({
      id: it.id, name: String(it.name).trim(), qty: Number(it.qty) || 1,
      returnable: !!it.returnable, chargeable: !!it.chargeable,
      rate: it.chargeable ? (Number(it.rate) || 0) : 0,
      taxPercent: it.chargeable ? (Number(it.taxPercent) || 0) : 0,
      returned: !!it.returned, hsn: it.hsn || '', unit: it.unit || 'Nos',
    }));
    setSaving(true);
    try { await onSave(clean, roomTaxPercent); } finally { setSaving(false); }
  };

  const chip = { fontSize: '0.74rem', padding: '0.28rem 0.55rem', borderRadius: 999 };
  const toggleBtn = { fontSize: '0.72rem', padding: '0.25rem 0.5rem' };

  return (
    <div className="modal-overlay"><div className="modal-content" style={{ maxWidth: 680, maxHeight: '90vh', overflowY: 'auto' }}>
      <div className="flex justify-between items-center mb-4">
        <h3 className="section-title" style={{ margin: 0 }}><Package size={18} style={{ verticalAlign: '-3px', marginRight: 6 }} />Room {roomNos || ''} — Items</h3>
        <button className="icon-btn" onClick={onClose}><X size={18} /></button>
      </div>
      {/* Stay summary — guest, dates, tariff and the room charge so far. */}
      <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '10px 12px', marginTop: '-0.3rem', marginBottom: '0.9rem', background: 'var(--bg-subtle, rgba(0,0,0,0.02))' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '0.95rem' }}>{booking.guestName || 'Guest'}</strong>
          {booking.guestPhone && <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>📞 {booking.guestPhone}</span>}
        </div>
        {(booking.companyName || booking.guestGstin) && (
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>
            {booking.companyName || ''}{booking.companyName && booking.guestGstin ? ' · ' : ''}{booking.guestGstin ? `GSTIN ${booking.guestGstin}` : ''}
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '6px 14px', marginTop: 8, fontSize: '0.8rem' }}>
          <div><span style={{ color: 'var(--text-muted)' }}>Room</span><br /><strong>{roomNos || '—'}{roomType ? ` · ${roomType}` : ''}</strong></div>
          <div><span style={{ color: 'var(--text-muted)' }}>Stay</span><br /><strong>{fmtDate(booking.checkIn)} → {fmtDate(booking.checkOut)}</strong> · {stayNights} night{stayNights > 1 ? 's' : ''}</div>
          <div><span style={{ color: 'var(--text-muted)' }}>Tariff</span><br /><strong>{formatCurrency(perNight, currency)}</strong>/night{roomObjs.length > 1 ? ` · ${roomObjs.length} rooms` : ''}</div>
          <div><span style={{ color: 'var(--text-muted)' }}>Room charge</span><br /><strong>{formatCurrency(roomCharge, currency)}</strong></div>
          <div>
            <span style={{ color: 'var(--text-muted)' }}>Room GST</span><br />
            <select className="form-input" style={{ width: 80, padding: '2px 6px', marginTop: 2 }} value={roomTaxPercent} onChange={(e) => setRoomTaxPercent(Number(e.target.value))} title="GST % on room charges">
              {TAX_OPTIONS.map((t) => <option key={t} value={t}>{t}%</option>)}
            </select>
          </div>
          <div><span style={{ color: 'var(--text-muted)' }}>Advance paid</span><br /><strong style={{ color: advancePaid > 0 ? '#059669' : 'inherit' }}>{formatCurrency(advancePaid, currency)}</strong></div>
        </div>
        {booking.guests && <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 6 }}>Guests: {booking.guests}</div>}
        {booking.notes && <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>Note: {booking.notes}</div>}
      </div>

      <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 5 }}>Quick add — collect back</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 12 }}>
        {RETURN_PRESETS.map((n) => <button key={n} className="btn btn-secondary" style={chip} onClick={() => add({ name: n, returnable: true })}><Plus size={12} /> {n}</button>)}
      </div>
      <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 5 }}>Quick add — chargeable</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 12 }}>
        {CHARGE_PRESETS.map((n) => <button key={n} className="btn btn-secondary" style={chip} onClick={() => add({ name: n, chargeable: true })}><Plus size={12} /> {n}</button>)}
      </div>

      {items.length === 0 ? (
        <div style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.84rem', padding: '1.2rem 0' }}>No items yet. Tap a chip above, or add a custom item.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
          {items.map((it) => (
            <div key={it.id} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '7px 9px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}>
              <input className="form-input" style={{ flex: '1 1 150px', minWidth: 120 }} value={it.name} onChange={(e) => patch(it.id, { name: e.target.value })} placeholder="Item name" />
              <input type="number" className="form-input" style={{ width: 62 }} value={it.qty} min="1" step="1" onChange={(e) => patch(it.id, { qty: e.target.value })} title="Quantity" />
              <button className={`btn ${it.returnable ? 'btn-primary' : 'btn-secondary'}`} style={toggleBtn} onClick={() => patch(it.id, { returnable: !it.returnable })} title="Must be collected back at checkout">Collect back</button>
              <button className={`btn ${it.chargeable ? 'btn-primary' : 'btn-secondary'}`} style={toggleBtn} onClick={() => patch(it.id, { chargeable: !it.chargeable })} title="Add to the bill at checkout">Chargeable</button>
              {it.chargeable && (<>
                <input type="number" className="form-input" style={{ width: 92 }} value={it.rate} min="0" step="any" onChange={(e) => patch(it.id, { rate: e.target.value })} placeholder="Rate" title="Rate per unit" />
                <select className="form-input" style={{ width: 74 }} value={it.taxPercent} onChange={(e) => patch(it.id, { taxPercent: Number(e.target.value) })} title="GST %">
                  {TAX_OPTIONS.map((t) => <option key={t} value={t}>{t}%</option>)}
                </select>
              </>)}
              {it.returnable && (
                <button className={`btn ${it.returned ? 'btn-primary' : 'btn-secondary'}`} style={toggleBtn} onClick={() => patch(it.id, { returned: !it.returned })} title="Mark as returned">
                  <Check size={12} /> {it.returned ? 'Returned' : 'Return?'}
                </button>
              )}
              <button className="icon-btn icon-btn-red" onClick={() => remove(it.id)} title="Remove"><Trash2 size={14} /></button>
            </div>
          ))}
        </div>
      )}

      <div style={{ marginTop: 10 }}>
        <button className="btn btn-secondary" style={{ fontSize: '0.78rem' }} onClick={() => add({})}><Plus size={14} /> Custom item</button>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginTop: 14, flexWrap: 'wrap' }}>
        <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
          <div>Est. total (incl. GST): <strong style={{ color: 'var(--text)' }}>{formatCurrency(estTotal, currency)}</strong>
            <span style={{ color: 'var(--text-muted)' }}> (room {formatCurrency(roomCharge, currency)}{chargeTotal > 0 ? ` + extras ${formatCurrency(chargeTotal, currency)}` : ''} + GST {formatCurrency(estGst, currency)})</span>
          </div>
          {advancePaid > 0 && (
            <div style={{ marginTop: 2 }}>Advance {formatCurrency(advancePaid, currency)} · <strong style={{ color: balanceDue > 0 ? '#dc2626' : '#059669' }}>Balance {formatCurrency(balanceDue, currency)}</strong></div>
          )}
          {pendingReturns > 0 && <div style={{ marginTop: 2 }}>{pendingReturns} item{pendingReturns > 1 ? 's' : ''} to collect back</div>}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </div></div>
  );
}

// Room charge + extras + GST figures for a stay, for a given number of nights.
// Mirrors billFromBooking (per room: nights × rate; rooms billed at the
// booking's chosen room GST %, default 0).
function stayFigures(booking, rooms, nights) {
  const roomObjs = (booking.roomIds || []).map((id) => rooms.find((r) => r.id === id)).filter(Boolean);
  const roomCharge = roomObjs.length
    ? roomObjs.reduce((s, r) => s + nights * Number(booking.ratePerNight || r.baseRate || 0), 0)
    : nights * Number(booking.ratePerNight || 0);
  const extras = (booking.roomItems || []).filter((it) => it.chargeable && Number(it.rate) > 0);
  const chargeTotal = extras.reduce((s, it) => s + (Number(it.qty) || 0) * (Number(it.rate) || 0), 0);
  const roomTax = Number(booking.roomTaxPercent) || 0;
  const estGst = roomCharge * (roomTax / 100) + extras.reduce((s, it) => s + (Number(it.qty) || 0) * (Number(it.rate) || 0) * (Number(it.taxPercent) || 0) / 100, 0);
  const advance = Number(booking.advance) || 0;
  const estTotal = roomCharge + chargeTotal + estGst;
  return { roomObjs, roomCharge, extras, chargeTotal, estGst, advance, estTotal, balance: estTotal - advance };
}

// ---------------- Stay details (read-only) ----------------
// Opened by clicking a row in History — the full picture of a past stay:
// guest, room, dates, tariff, room GST, advance, items issued, and the bill
// breakdown. Checked-out stays can be re-billed straight from here.
function StayDetailModal({ booking: b, rooms, currency, onClose, onBill }) {
  const nights = nightsBetween(b.checkIn, b.checkOut) || 1;
  const fig = stayFigures(b, rooms, nights);
  const roomNos = fig.roomObjs.map((r) => r.number).filter(Boolean).join(', ');
  const roomType = fig.roomObjs.map((r) => r.type).filter(Boolean).join(', ');
  const perNight = nights ? fig.roomCharge / nights : 0;
  const roomTax = Number(b.roomTaxPercent) || 0;
  const returnItems = (b.roomItems || []).filter((it) => it.returnable);
  const cancelled = b.status === 'cancelled';
  const STATUS_LABEL = { reserved: 'Reserved', 'checked-in': 'Checked in', 'checked-out': 'Checked out', cancelled: 'Cancelled' };
  const statusLabel = STATUS_LABEL[b.status] || b.status || '—';
  const statusColor = cancelled ? 'var(--text-muted)' : (STATUS[b.status]?.color || STATUS.occupied.color);
  const row = { display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: '0.85rem', padding: '2px 0' };
  const muted = { color: 'var(--text-muted)' };
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 560, maxHeight: '90vh', overflowY: 'auto' }}>
        <div className="flex justify-between items-center mb-4">
          <h3 className="section-title" style={{ margin: 0 }}><ReceiptText size={18} style={{ verticalAlign: '-3px', marginRight: 6 }} />{b.guestName || 'Guest'} — Stay details</h3>
          <button className="icon-btn" onClick={onClose}><X size={18} /></button>
        </div>

        {/* Guest + stay summary */}
        <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '10px 12px', marginBottom: '0.9rem', background: 'var(--bg-subtle, rgba(0,0,0,0.02))' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '0.95rem' }}>{b.guestName || 'Guest'}</strong>
            <span style={{ fontWeight: 600, fontSize: '0.8rem', color: statusColor }}>{statusLabel}</span>
          </div>
          {b.guestPhone && <div style={{ fontSize: '0.8rem', ...muted, marginTop: 2 }}>📞 {b.guestPhone}</div>}
          {(b.companyName || b.guestGstin) && (
            <div style={{ fontSize: '0.78rem', ...muted, marginTop: 2 }}>
              {b.companyName || ''}{b.companyName && b.guestGstin ? ' · ' : ''}{b.guestGstin ? `GSTIN ${b.guestGstin}` : ''}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '6px 14px', marginTop: 8, fontSize: '0.8rem' }}>
            <div><span style={muted}>Room</span><br /><strong>{roomNos || '—'}{roomType ? ` · ${roomType}` : ''}</strong></div>
            <div><span style={muted}>Stay</span><br /><strong>{fmtDate(b.checkIn)} → {fmtDate(b.checkOut)}</strong> · {nights} night{nights > 1 ? 's' : ''}</div>
            <div><span style={muted}>Tariff</span><br /><strong>{formatCurrency(perNight, currency)}</strong>/night{fig.roomObjs.length > 1 ? ` · ${fig.roomObjs.length} rooms` : ''}</div>
            <div><span style={muted}>Advance paid</span><br /><strong style={{ color: fig.advance > 0 ? '#059669' : 'inherit' }}>{formatCurrency(fig.advance, currency)}</strong></div>
          </div>
          {b.guests && <div style={{ fontSize: '0.78rem', ...muted, marginTop: 6 }}>Guests: {b.guests}</div>}
          {b.notes && <div style={{ fontSize: '0.78rem', ...muted, marginTop: 2 }}>Note: {b.notes}</div>}
        </div>

        {/* Chargeable extras issued to the room */}
        {fig.extras.length > 0 && (
          <div style={{ marginBottom: '0.9rem' }}>
            <div style={{ fontSize: '0.72rem', fontWeight: 700, ...muted, textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 5 }}>Chargeable extras</div>
            {fig.extras.map((it, i) => (
              <div key={it.id || i} style={row}>
                <span>{it.name} <span style={muted}>× {Number(it.qty) || 1}{Number(it.taxPercent) ? ` · ${it.taxPercent}% GST` : ''}</span></span>
                <strong>{formatCurrency((Number(it.qty) || 0) * (Number(it.rate) || 0), currency)}</strong>
              </div>
            ))}
          </div>
        )}

        {/* Collect-back amenities and whether they came back */}
        {returnItems.length > 0 && (
          <div style={{ marginBottom: '0.9rem' }}>
            <div style={{ fontSize: '0.72rem', fontWeight: 700, ...muted, textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 5 }}>Collect back</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {returnItems.map((it, i) => (
                <span key={it.id || i} style={{ fontSize: '0.78rem', padding: '0.2rem 0.5rem', borderRadius: 999, border: '1px solid var(--border)', color: it.returned ? '#059669' : '#dc2626' }}>
                  {it.returned ? '✓' : '•'} {it.name}{Number(it.qty) > 1 ? ` ×${it.qty}` : ''}{it.returned ? '' : ' (not returned)'}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Bill breakdown */}
        <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
          <div style={row}><span style={muted}>Room charge ({nights} night{nights > 1 ? 's' : ''})</span><span>{formatCurrency(fig.roomCharge, currency)}</span></div>
          {fig.chargeTotal > 0 && <div style={row}><span style={muted}>Extras</span><span>{formatCurrency(fig.chargeTotal, currency)}</span></div>}
          <div style={row}><span style={muted}>GST{roomTax ? ` (room ${roomTax}%)` : ''}</span><span>{formatCurrency(fig.estGst, currency)}</span></div>
          <div style={{ ...row, fontWeight: 700, fontSize: '0.92rem', borderTop: '1px dashed var(--border)', marginTop: 4, paddingTop: 6 }}><span>Total</span><span>{formatCurrency(fig.estTotal, currency)}</span></div>
          {fig.advance > 0 && <div style={row}><span style={muted}>Advance paid</span><span>− {formatCurrency(fig.advance, currency)}</span></div>}
          {fig.advance > 0 && <div style={{ ...row, fontWeight: 700, color: fig.balance > 0 ? '#dc2626' : '#059669' }}><span>Balance</span><span>{formatCurrency(fig.balance, currency)}</span></div>}
        </div>

        <div className="flex justify-end" style={{ gap: 8, marginTop: 16 }}>
          <button className="btn btn-secondary" onClick={onClose}>Close</button>
          {b.status === 'checked-out' && <button className="btn btn-primary" onClick={() => onBill(b)}><ReceiptText size={15} /> Bill</button>}
        </div>
      </div>
    </div>
  );
}

// ---------------- Checkout dialog ----------------
// Confirms the ACTUAL check-out date (early departure or extended stay) and bills
// real nights (minimum 1). The invoice uses this date, not the booked one.
function CheckoutModal({ booking, rooms, currency, onCancel, onConfirm }) {
  const bookedNights = nightsBetween(booking.checkIn, booking.checkOut) || 1;
  const today = localToday();
  const [coDate, setCoDate] = useState(today < booking.checkIn ? booking.checkIn : today);
  const [saving, setSaving] = useState(false);
  const nights = Math.max(1, nightsBetween(booking.checkIn, coDate));
  const fig = stayFigures(booking, rooms, nights);
  const roomNos = fig.roomObjs.map((r) => r.number).filter(Boolean).join(', ');
  const pending = (booking.roomItems || []).filter((it) => it.returnable && !it.returned);
  const diff = nights - bookedNights;
  const line = { display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: '0.85rem', padding: '2px 0' };
  const go = async () => { setSaving(true); try { await onConfirm(coDate); } finally { setSaving(false); } };
  return (
    <div className="modal-overlay"><div className="modal-content" style={{ maxWidth: 480 }}>
      <div className="flex justify-between items-center mb-4">
        <h3 className="section-title" style={{ margin: 0 }}><ReceiptText size={18} style={{ verticalAlign: '-3px', marginRight: 6 }} />Checkout — Room {roomNos}</h3>
        <button className="icon-btn" onClick={onCancel}><X size={18} /></button>
      </div>
      <div style={{ fontSize: '0.85rem', marginBottom: 10 }}><strong>{booking.guestName || 'Guest'}</strong> · booked {fmtDate(booking.checkIn)} → {fmtDate(booking.checkOut)} ({bookedNights} night{bookedNights > 1 ? 's' : ''})</div>
      <div className="form-group" style={{ marginBottom: 10 }}>
        <label className="form-label">Actual check-out date</label>
        <input type="date" className="form-input" value={coDate} min={booking.checkIn} onChange={(e) => setCoDate(e.target.value)} />
        <small className="form-hint" style={{ display: 'block', marginTop: 4, color: diff === 0 ? 'var(--text-muted)' : (diff < 0 ? '#dc2626' : '#b45309') }}>
          Billing {nights} night{nights > 1 ? 's' : ''}{diff < 0 ? ` — early checkout (${-diff} fewer than booked)` : diff > 0 ? ` — ${diff} night${diff > 1 ? 's' : ''} more than booked` : ' — as booked'}
        </small>
      </div>
      <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
        <div style={line}><span>Room charge ({nights} × tariff)</span><strong>{formatCurrency(fig.roomCharge, currency)}</strong></div>
        {fig.chargeTotal > 0 && <div style={line}><span>Extras ({fig.extras.length})</span><strong>{formatCurrency(fig.chargeTotal, currency)}</strong></div>}
        <div style={line}><span>GST (est.)</span><span>{formatCurrency(fig.estGst, currency)}</span></div>
        <div style={{ ...line, borderTop: '1px solid var(--border)', marginTop: 4, paddingTop: 6 }}><span style={{ fontWeight: 700 }}>Total (incl. GST)</span><strong>{formatCurrency(fig.estTotal, currency)}</strong></div>
        {fig.advance > 0 && <div style={line}><span>Advance paid</span><span style={{ color: '#059669' }}>− {formatCurrency(fig.advance, currency)}</span></div>}
        <div style={{ ...line, fontSize: '0.95rem' }}><span style={{ fontWeight: 700 }}>Balance due</span><strong style={{ color: fig.balance > 0 ? '#dc2626' : '#059669' }}>{formatCurrency(fig.balance, currency)}</strong></div>
      </div>
      {pending.length > 0 && (
        <div style={{ marginTop: 10, border: '1px solid #f59e0b', background: 'rgba(245,158,11,0.08)', borderRadius: 8, padding: '7px 10px', fontSize: '0.8rem' }}>
          ⚠ Not collected back yet: {pending.map((it) => `${it.name}${Number(it.qty) > 1 ? ` ×${it.qty}` : ''}`).join(', ')}
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <button className="btn btn-secondary" onClick={onCancel} disabled={saving}>Cancel</button>
        <button className="btn btn-primary" onClick={go} disabled={saving}>{saving ? 'Billing…' : 'Checkout & bill'}</button>
      </div>
    </div></div>
  );
}

// ---------------- Extend stay dialog ----------------
// Pushes the check-out date later for an in-house guest. The save is validated
// server-side, so a clash with another booking is rejected.
function ExtendModal({ booking, rooms, currency, onCancel, onConfirm }) {
  const [newOut, setNewOut] = useState(isoAddDays(booking.checkOut, 1));
  const [saving, setSaving] = useState(false);
  const addedNights = Math.max(0, nightsBetween(booking.checkOut, newOut));
  const roomObjs = (booking.roomIds || []).map((id) => rooms.find((r) => r.id === id)).filter(Boolean);
  const perNight = roomObjs.reduce((s, r) => s + Number(booking.ratePerNight || r.baseRate || 0), 0) || Number(booking.ratePerNight || 0);
  const addedCharge = addedNights * perNight;
  const roomNos = roomObjs.map((r) => r.number).filter(Boolean).join(', ');
  const valid = newOut > booking.checkOut;
  const go = async () => { if (!valid) return; setSaving(true); try { await onConfirm(newOut); } finally { setSaving(false); } };
  return (
    <div className="modal-overlay"><div className="modal-content" style={{ maxWidth: 440 }}>
      <div className="flex justify-between items-center mb-4">
        <h3 className="section-title" style={{ margin: 0 }}><CalendarPlus size={18} style={{ verticalAlign: '-3px', marginRight: 6 }} />Extend stay — Room {roomNos}</h3>
        <button className="icon-btn" onClick={onCancel}><X size={18} /></button>
      </div>
      <div style={{ fontSize: '0.85rem', marginBottom: 10 }}><strong>{booking.guestName || 'Guest'}</strong> · currently until {fmtDate(booking.checkOut)}</div>
      <div className="form-group">
        <label className="form-label">New check-out date</label>
        <input type="date" className="form-input" value={newOut} min={isoAddDays(booking.checkOut, 1)} onChange={(e) => setNewOut(e.target.value)} />
        <small className="form-hint" style={{ display: 'block', marginTop: 4, color: valid ? '#b45309' : '#dc2626' }}>
          {valid ? `+${addedNights} night${addedNights > 1 ? 's' : ''} · about ${formatCurrency(addedCharge, currency)} more (before GST)` : 'Pick a date after the current check-out.'}
        </small>
      </div>
      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 6 }}>The extra night(s) are billed automatically at checkout.</div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <button className="btn btn-secondary" onClick={onCancel} disabled={saving}>Cancel</button>
        <button className="btn btn-primary" onClick={go} disabled={saving || !valid}>{saving ? 'Saving…' : 'Extend'}</button>
      </div>
    </div></div>
  );
}
