"""V4 live auction plate queue — CRUD, selection, sold state."""

from __future__ import annotations

from django.core.cache import cache
from django.db import transaction
from django.db.models import Max, Q
from django.utils import timezone

from .models import LiveAuctionQueueEntry, LiveBroadcastSession

VALID_PLATE_TYPES = {c[0] for c in LiveBroadcastSession.PLATE_TYPE_CHOICES}
PHONE_TYPES = {"du", "etisalat"}
ADD_DISPLAY_IDEMPOTENCY_TTL = 300


def normalize_code(raw) -> str:
	return str(raw or "").strip().upper()[:10]


def normalize_number(raw) -> str:
	return str(raw or "").strip()[:10]


def normalize_phone(raw) -> str:
	return str(raw or "").strip()[:30]


def validate_plate_fields(plate_type: str, code: str, number: str, phone_number: str = "") -> str | None:
	"""Return Arabic error message or None if valid."""
	if plate_type not in VALID_PLATE_TYPES:
		return "نوع اللوحة غير صالح"
	if plate_type in PHONE_TYPES:
		if not normalize_phone(phone_number) and not normalize_number(number):
			return "رقم الهاتف مطلوب"
		return None
	if not normalize_number(number):
		return "رقم اللوحة مطلوب"
	# Codes may be blank for some layouts; letters must be A–Z / AA-style when present
	c = normalize_code(code)
	if c and not all(ch.isalnum() for ch in c):
		return "رمز اللوحة غير صالح"
	return None


def serialize_entry(entry: LiveAuctionQueueEntry, active_id: int | None = None) -> dict:
	return {
		"id": entry.id,
		"plate_type": entry.plate_type,
		"code": entry.code,
		"number": entry.number,
		"phone_number": entry.phone_number,
		"sort_order": entry.sort_order,
		"is_sold": bool(entry.is_sold),
		"sold_at": entry.sold_at.isoformat() if entry.sold_at else None,
		"is_active": active_id is not None and entry.id == active_id,
		"created_at": entry.created_at.isoformat() if entry.created_at else None,
		"updated_at": entry.updated_at.isoformat() if entry.updated_at else None,
	}


def queue_queryset(session: LiveBroadcastSession):
	return session.queue_entries.all().order_by("sort_order", "id")


def serialize_queue(
	session: LiveBroadcastSession,
	*,
	page: int = 1,
	page_size: int = 15,
) -> dict:
	qs = queue_queryset(session)
	total = qs.count()
	page = max(1, int(page or 1))
	page_size = max(1, min(50, int(page_size or 15)))
	pages = max(1, (total + page_size - 1) // page_size) if total else 1
	if page > pages:
		page = pages
	start = (page - 1) * page_size
	end = start + page_size
	active_id = session.active_queue_entry_id
	entries = [serialize_entry(e, active_id) for e in qs[start:end]]
	sold_count = qs.filter(is_sold=True).count()
	return {
		"entries": entries,
		"total": total,
		"page": page,
		"page_size": page_size,
		"pages": pages,
		"sold_count": sold_count,
		"available_count": max(0, total - sold_count),
		"active_queue_entry_id": active_id,
	}


def apply_entry_to_session(session: LiveBroadcastSession, entry: LiveAuctionQueueEntry) -> None:
	session.plate_type = entry.plate_type
	session.code = entry.code or ""
	session.number = entry.number or ""
	session.phone_number = entry.phone_number or ""
	session.active_queue_entry = entry


def find_duplicate_entry(
	session: LiveBroadcastSession,
	*,
	plate_type: str,
	code: str,
	number: str,
	phone_number: str = "",
) -> LiveAuctionQueueEntry | None:
	"""Return an existing queue row with the same plate identity, if any."""
	qs = queue_queryset(session).filter(plate_type=plate_type)
	if plate_type in PHONE_TYPES:
		phone = normalize_phone(phone_number) or normalize_number(number)
		if not phone:
			return None
		return (
			qs.filter(Q(phone_number__iexact=phone) | Q(number=phone))
			.order_by("sort_order", "id")
			.first()
		)
	return (
		qs.filter(code__iexact=normalize_code(code), number=normalize_number(number))
		.order_by("sort_order", "id")
		.first()
	)


@transaction.atomic
def add_entry(session: LiveBroadcastSession, data: dict) -> tuple[LiveAuctionQueueEntry | None, str | None]:
	plate_type = str(data.get("plate_type") or session.plate_type or "dubai")
	code = normalize_code(data.get("code"))
	number = normalize_number(data.get("number"))
	phone = normalize_phone(data.get("phone_number"))
	err = validate_plate_fields(plate_type, code, number, phone)
	if err:
		return None, err
	dup = find_duplicate_entry(
		session,
		plate_type=plate_type,
		code=code,
		number=number,
		phone_number=phone,
	)
	if dup is not None:
		return None, "هذه اللوحة موجودة بالفعل في القائمة"
	agg = queue_queryset(session).aggregate(m=Max("sort_order"))
	next_order = int(agg["m"] or 0) + 1
	entry = LiveAuctionQueueEntry.objects.create(
		session=session,
		plate_type=plate_type,
		code=code,
		number=number,
		phone_number=phone,
		sort_order=next_order,
		is_sold=False,
		sold_at=None,
	)
	return entry, None


@transaction.atomic
def add_and_display(
	session: LiveBroadcastSession,
	data: dict,
	*,
	client_request_id: str | None = None,
) -> tuple[LiveAuctionQueueEntry | None, str | None, dict]:
	"""
	Create a new AVAILABLE queue entry and select it as the active plate.

	Atomic: validation failure leaves the active plate and sale flags unchanged.
	Optional client_request_id makes safe retries after a lost network response.
	"""
	meta: dict = {"idempotent": False, "code": None}
	req_id = str(client_request_id or "").strip()[:64]
	cache_key = None
	if req_id:
		cache_key = f"h2v4:add_display:{session.pk}:{req_id}"
		cached = cache.get(cache_key)
		if cached is not None:
			try:
				entry = queue_queryset(session).select_for_update().get(pk=int(cached))
			except (LiveAuctionQueueEntry.DoesNotExist, TypeError, ValueError):
				entry = None
			if entry is not None:
				if session.active_queue_entry_id != entry.id:
					selected, serr = select_entry(session, entry.id)
					if serr:
						return None, serr, meta
					entry = selected
				meta["idempotent"] = True
				meta["code"] = "IDEMPOTENT_REPLAY"
				return entry, None, meta

	entry, aerr = add_entry(session, data)
	if aerr or not entry:
		meta["code"] = "DUPLICATE" if aerr and "موجودة بالفعل" in (aerr or "") else "ADD_FAILED"
		return None, aerr or "تعذر إضافة اللوحة", meta

	selected, serr = select_entry(session, entry.id)
	if serr or not selected:
		# Abort the whole create+select so no orphaned incomplete activation remains.
		transaction.set_rollback(True)
		meta["code"] = "SELECT_FAILED"
		return None, serr or "تعذر عرض اللوحة الجديدة", meta
	if cache_key:
		cache.set(cache_key, selected.id, ADD_DISPLAY_IDEMPOTENCY_TTL)
	return selected, None, meta


@transaction.atomic
def update_entry(
	session: LiveBroadcastSession,
	entry_id: int,
	data: dict,
) -> tuple[LiveAuctionQueueEntry | None, str | None]:
	try:
		entry = queue_queryset(session).select_for_update().get(pk=entry_id)
	except LiveAuctionQueueEntry.DoesNotExist:
		return None, "Entry not found"
	plate_type = str(data.get("plate_type", entry.plate_type))
	code = normalize_code(data.get("code", entry.code))
	number = normalize_number(data.get("number", entry.number))
	phone = normalize_phone(data.get("phone_number", entry.phone_number))
	err = validate_plate_fields(plate_type, code, number, phone)
	if err:
		return None, err
	entry.plate_type = plate_type
	entry.code = code
	entry.number = number
	entry.phone_number = phone
	entry.save(
		update_fields=["plate_type", "code", "number", "phone_number", "updated_at"]
	)
	if session.active_queue_entry_id == entry.id:
		apply_entry_to_session(session, entry)
		session.save(
			update_fields=["plate_type", "code", "number", "phone_number", "updated_at"]
		)
	return entry, None


@transaction.atomic
def delete_entry(session: LiveBroadcastSession, entry_id: int) -> str | None:
	try:
		entry = queue_queryset(session).select_for_update().get(pk=entry_id)
	except LiveAuctionQueueEntry.DoesNotExist:
		return "Entry not found"
	was_active = session.active_queue_entry_id == entry.id
	entry.delete()
	if was_active:
		session.active_queue_entry = None
		session.save(update_fields=["active_queue_entry", "updated_at"])
	return None


@transaction.atomic
def reorder_entries(session: LiveBroadcastSession, ordered_ids: list[int]) -> str | None:
	ids = [int(x) for x in ordered_ids]
	existing = list(queue_queryset(session).select_for_update())
	by_id = {e.id: e for e in existing}
	if set(ids) != set(by_id.keys()):
		return "Reorder must include every queue entry id exactly once"
	for idx, eid in enumerate(ids):
		e = by_id[eid]
		if e.sort_order != idx:
			e.sort_order = idx
			e.save(update_fields=["sort_order", "updated_at"])
	return None


@transaction.atomic
def select_entry(session: LiveBroadcastSession, entry_id: int) -> tuple[LiveAuctionQueueEntry | None, str | None]:
	try:
		entry = queue_queryset(session).select_for_update().get(pk=entry_id)
	except LiveAuctionQueueEntry.DoesNotExist:
		return None, "Entry not found"
	apply_entry_to_session(session, entry)
	# Quiet visual restore: stamp follows persisted entry.is_sold.
	# Do NOT bump sold_event_id — redisplay must not replay fireworks / sale FX.
	ns = session.new_style if isinstance(session.new_style, dict) else {}
	ns = dict(ns)
	ns["sold_imprint_active"] = bool(entry.is_sold)
	session.new_style = ns
	session.save(
		update_fields=[
			"plate_type",
			"code",
			"number",
			"phone_number",
			"active_queue_entry",
			"new_style",
			"updated_at",
		]
	)
	return entry, None


@transaction.atomic
def navigate(session: LiveBroadcastSession, direction: str) -> tuple[LiveAuctionQueueEntry | None, str | None]:
	entries = list(queue_queryset(session))
	if not entries:
		return None, "Queue is empty"
	ids = [e.id for e in entries]
	cur = session.active_queue_entry_id
	if cur not in ids:
		return select_entry(session, ids[0])
	idx = ids.index(cur)
	if direction in ("next", "right", "forward"):
		if idx >= len(ids) - 1:
			return None, "At last plate"
		return select_entry(session, ids[idx + 1])
	if direction in ("prev", "previous", "left", "back"):
		if idx <= 0:
			return None, "At first plate"
		return select_entry(session, ids[idx - 1])
	return None, "Invalid direction"


def _session_lot_payload(session: LiveBroadcastSession) -> dict:
	return {
		"plate_type": session.plate_type,
		"code": normalize_code(session.code),
		"number": normalize_number(session.number),
		"phone_number": normalize_phone(session.phone_number),
	}


def find_matching_entries(session: LiveBroadcastSession, *, for_update: bool = False):
	"""Queue rows that match the session's currently displayed plate identity."""
	payload = _session_lot_payload(session)
	qs = queue_queryset(session)
	if for_update:
		qs = qs.select_for_update()
	qs = qs.filter(plate_type=payload["plate_type"])
	if payload["plate_type"] in PHONE_TYPES:
		phone = payload["phone_number"]
		number = payload["number"]
		# Prefer exact phone match; also allow number-only rows used as phone digits
		q = Q()
		if phone:
			q |= Q(phone_number__iexact=phone) | Q(number=phone)
		if number:
			q |= Q(number=number) | Q(phone_number__iexact=number)
		if not q:
			return qs.none()
		return qs.filter(q)
	return qs.filter(code__iexact=payload["code"], number=payload["number"])


@transaction.atomic
def set_entry_sold(
	session: LiveBroadcastSession,
	entry_id: int | None,
	sold: bool,
) -> tuple[LiveAuctionQueueEntry | None, str | None]:
	eid = entry_id or session.active_queue_entry_id
	if not eid:
		return None, "No active queue entry"
	try:
		entry = queue_queryset(session).select_for_update().get(pk=eid)
	except LiveAuctionQueueEntry.DoesNotExist:
		return None, "Entry not found"
	entry.is_sold = bool(sold)
	entry.sold_at = timezone.now() if sold else None
	entry.save(update_fields=["is_sold", "sold_at", "updated_at"])
	return entry, None


@transaction.atomic
def resolve_entry_for_current_lot(
	session: LiveBroadcastSession,
) -> tuple[LiveAuctionQueueEntry | None, str | None, dict]:
	"""
	Ensure session.active_queue_entry points at the displayed lot.
	Returns (entry, error, meta) where meta may include code=AMBIGUOUS_QUEUE_MATCH|NO_PLATE|CREATED.
	"""
	meta: dict = {"created": False, "code": None}
	if session.active_queue_entry_id:
		try:
			entry = queue_queryset(session).select_for_update().get(pk=session.active_queue_entry_id)
			return entry, None, meta
		except LiveAuctionQueueEntry.DoesNotExist:
			session.active_queue_entry = None
			session.save(update_fields=["active_queue_entry", "updated_at"])

	payload = _session_lot_payload(session)
	err = validate_plate_fields(
		payload["plate_type"], payload["code"], payload["number"], payload["phone_number"]
	)
	if err:
		meta["code"] = "NO_PLATE"
		return None, err, meta

	matches = list(find_matching_entries(session, for_update=True))
	if len(matches) > 1:
		meta["code"] = "AMBIGUOUS_QUEUE_MATCH"
		ids = ", ".join(str(m.id) for m in matches)
		return (
			None,
			(
				"Multiple queue entries match the displayed plate "
				f"(ids: {ids}). Select the correct entry in the auction queue, then press SOLD."
			),
			meta,
		)
	if len(matches) == 1:
		entry, serr = select_entry(session, matches[0].id)
		if serr:
			return None, serr, meta
		return entry, None, meta

	entry, aerr = add_entry(session, payload)
	if aerr or not entry:
		return None, aerr or "Could not create queue entry", meta
	meta["created"] = True
	entry, serr = select_entry(session, entry.id)
	if serr:
		return None, serr, meta
	return entry, None, meta


@transaction.atomic
def persist_sale_state(
	session: LiveBroadcastSession,
	*,
	sold: bool,
	entry_id: int | None = None,
) -> tuple[LiveAuctionQueueEntry | None, str | None, dict]:
	"""
	Persist SOLD/UNSOLD against a queue entry for the current lot.

	When entry_id is omitted:
	- use active queue entry, else match displayed plate, else create one.
	- ambiguous matches return an actionable error (no guess).

	Idempotent: repeating SOLD on an already-sold entry (or UNSOLD on unsold)
	returns success with meta["already"]=True and does not change timestamps again.
	"""
	meta: dict = {"already": False, "created": False, "code": None}

	if entry_id is not None:
		try:
			entry = queue_queryset(session).select_for_update().get(pk=int(entry_id))
		except (LiveAuctionQueueEntry.DoesNotExist, TypeError, ValueError):
			return None, "Entry not found", meta
		# Keep active pointer aligned when selling the current lot's entry
		if session.active_queue_entry_id != entry.id:
			# Only auto-select when identity matches displayed plate
			matches = find_matching_entries(session)
			if matches.filter(pk=entry.id).exists() or session.active_queue_entry_id is None:
				apply_entry_to_session(session, entry)
				session.save(
					update_fields=[
						"plate_type",
						"code",
						"number",
						"phone_number",
						"active_queue_entry",
						"updated_at",
					]
				)
	else:
		entry, rerr, rmeta = resolve_entry_for_current_lot(session)
		meta["created"] = bool(rmeta.get("created"))
		meta["code"] = rmeta.get("code")
		if rerr:
			return None, rerr, meta

	assert entry is not None
	entry = queue_queryset(session).select_for_update().get(pk=entry.id)

	if sold:
		if entry.is_sold:
			meta["already"] = True
			if session.active_queue_entry_id != entry.id:
				apply_entry_to_session(session, entry)
				session.save(
					update_fields=[
						"plate_type",
						"code",
						"number",
						"phone_number",
						"active_queue_entry",
						"updated_at",
					]
				)
			return entry, None, meta
		entry.is_sold = True
		entry.sold_at = timezone.now()
		entry.save(update_fields=["is_sold", "sold_at", "updated_at"])
	else:
		if not entry.is_sold:
			meta["already"] = True
			return entry, None, meta
		entry.is_sold = False
		entry.sold_at = None
		entry.save(update_fields=["is_sold", "sold_at", "updated_at"])

	if session.active_queue_entry_id != entry.id:
		apply_entry_to_session(session, entry)
		session.save(
			update_fields=[
				"plate_type",
				"code",
				"number",
				"phone_number",
				"active_queue_entry",
				"updated_at",
			]
		)
	return entry, None, meta


def ensure_active_from_session_lot(session: LiveBroadcastSession) -> LiveAuctionQueueEntry | None:
	"""If session has a lot but no active entry, create one so edits stay queue-backed."""
	entry, err, _meta = resolve_entry_for_current_lot(session)
	if err:
		return None
	return entry
