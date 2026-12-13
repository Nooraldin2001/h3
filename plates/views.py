from django.core.paginator import Paginator
from django.shortcuts import render
from django.db import transaction
from django.db.models import Q
from django.db.models.functions import Length
from django.shortcuts import get_object_or_404
from django.contrib import messages
from django.contrib.auth.views import LoginView
from django.core.mail import send_mail
from django.conf import settings
from django.utils.translation import gettext_lazy as _
from django.http import Http404, JsonResponse
from django.utils import timezone
from django.views.decorators.http import require_http_methods
from django.views.decorators.csrf import csrf_exempt, ensure_csrf_cookie
from django.utils.decorators import method_decorator
from django.urls import reverse
from datetime import timedelta
import json
import math
from decimal import Decimal, InvalidOperation

from .decorators import live_auction_enabled, superuser_required
from .models import (
	Plate,
	Emirate,
	PlateType,
	Slider,
	Page,
	SiteSettings,
	LiveBroadcastSession,
	LiveAuctionQueueEntry,
)
from .forms import ContactForm, SellPlateForm
from .new_style import (
	apply_new_style_patch,
	bump_event,
	ensure_aging_started,
	normalize_new_style,
	plate_identity,
	reset_aging_clock,
)
from . import queue_services


def home(request):
	slides = Slider.objects.filter(is_active=True).order_by("-created_at")[:5]
	context = {"emirates": Emirate.objects.all(), "types": PlateType.objects.all(), "slides": slides}
	return render(request, "plates/home.html", context)


def _filtered_queryset(request):
	queryset = Plate.objects.select_related("emirate", "plate_type").all()
	emirate = request.GET.get("emirate")
	ptype = request.GET.get("type")
	letter = request.GET.get("letter")
	contains = request.GET.get("search")
	min_price = request.GET.get("min_price")
	max_price = request.GET.get("max_price")
	starts_with = request.GET.get("starts_with")
	ends_with = request.GET.get("ends_with")
	numbers_count = request.GET.get("numbers_count")

	if emirate:
		queryset = queryset.filter(emirate__slug=emirate)
	if ptype:
		queryset = queryset.filter(plate_type__slug=ptype)
	if letter:
		queryset = queryset.filter(code__iexact=letter)
	if contains:
		queryset = queryset.filter(number__icontains=contains)
	if starts_with:
		queryset = queryset.filter(number__istartswith=starts_with)
	if ends_with:
		queryset = queryset.filter(number__iendswith=ends_with)
	if min_price:
		queryset = queryset.filter(price_aed__gte=min_price)
	if max_price:
		queryset = queryset.filter(price_aed__lte=max_price)
	if numbers_count:
		try:
			count = int(numbers_count)
			queryset = queryset.annotate(num_len=Length("number")).filter(num_len=count)
		except Exception:
			pass
	return queryset


def plates_list_partial(request):
	queryset = _filtered_queryset(request)
	paginator = Paginator(queryset, 12)
	page_number = request.GET.get("page") or 1
	page_obj = paginator.get_page(page_number)
	return render(
		request,
		"plates/partials/_list_wrapper.html",
		{"page_obj": page_obj, "plates": page_obj.object_list},
	)


def page_detail(request, slug: str):
	page = get_object_or_404(Page, slug=slug)
	return render(request, "pages/page.html", {"page": page})


def contact(request):
	if request.method == 'POST':
		form = ContactForm(request.POST)
		if form.is_valid():
			# Get site settings for email
			site_settings = SiteSettings.objects.first()
			
			# Send email
			subject = f"Contact Form: {form.cleaned_data['subject']}"
			message = f"""
Name: {form.cleaned_data['name']}
Email: {form.cleaned_data['email']}
Phone: {form.cleaned_data.get('phone', 'Not provided')}

Message:
{form.cleaned_data['message']}
"""
			recipient = site_settings.email if site_settings and site_settings.email else settings.DEFAULT_FROM_EMAIL
			
			try:
				send_mail(
					subject,
					message,
					settings.DEFAULT_FROM_EMAIL,
					[recipient],
					fail_silently=False,
				)
				messages.success(request, _('Thank you! Your message has been sent successfully.'))
				form = ContactForm()  # Reset form
			except Exception as e:
				messages.error(request, _('Sorry, there was an error sending your message. Please try again later.'))
	else:
		form = ContactForm()
	
	return render(request, 'plates/contact.html', {'form': form})


def sell_plate(request):
	if request.method == 'POST':
		form = SellPlateForm(request.POST, request.FILES)
		if form.is_valid():
			# Get site settings for email
			site_settings = SiteSettings.objects.first()
			
			# Prepare email content
			subject = f"New Plate Listing: {form.cleaned_data['code']} {form.cleaned_data['number']}"
			message = f"""
New Plate Listing Submission

Seller Information:
Name: {form.cleaned_data['seller_name']}
Email: {form.cleaned_data['seller_email']}
Phone: {form.cleaned_data['seller_phone']}
WhatsApp: {form.cleaned_data.get('seller_whatsapp', 'Not provided')}

Plate Details:
Emirate: {form.cleaned_data['emirate']}
Plate Type: {form.cleaned_data['plate_type']}
Code: {form.cleaned_data['code']}
Number: {form.cleaned_data['number']}
Asking Price: {form.cleaned_data.get('price_aed', 'Not specified')} AED

Additional Notes:
{form.cleaned_data.get('additional_notes', 'None')}
"""
			recipient = site_settings.email if site_settings and site_settings.email else settings.DEFAULT_FROM_EMAIL
			
			try:
				# Send email
				send_mail(
					subject,
					message,
					settings.DEFAULT_FROM_EMAIL,
					[recipient],
					fail_silently=False,
				)
				
				# If image was uploaded, we could save it or attach it to email
				# For now, we'll just send the email notification
				
				messages.success(request, _('Thank you! Your plate listing has been submitted successfully. We will contact you soon.'))
				form = SellPlateForm()  # Reset form
			except Exception as e:
				messages.error(request, _('Sorry, there was an error submitting your plate listing. Please try again later.'))
	else:
		form = SellPlateForm()
	
	return render(request, 'plates/sell_plate.html', {'form': form})


def draw_plate(request):
	"""Render the draw your plate page"""
	emirates = Emirate.objects.all()
	plate_types = PlateType.objects.all()
	
	# Get available codes/letters
	codes = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 
	         'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
	         'AA', 'BB', 'CC', 'DD', 'EE', 'FF', '?']
	
	context = {
		'emirates': emirates,
		'plate_types': plate_types,
		'codes': codes,
	}
	return render(request, 'plates/draw_plate.html', context)


def live_auction_test(request):
	"""
	Hidden Live Auction page at /test (unlisted + noindex).

	Hiding rules:
	- If LIVE_AUCTION_TEST_ENABLED is False -> 404
	- If DEBUG True -> allow (for local dev)
	- If LIVE_AUCTION_TEST_PUBLIC True -> allow (public test page)
	- Otherwise require ?k=<LIVE_AUCTION_TEST_TOKEN> (and if token is empty -> 404)
	"""
	if not getattr(settings, "LIVE_AUCTION_TEST_ENABLED", True):
		raise Http404()

	if getattr(settings, "DEBUG", False) or getattr(settings, "LIVE_AUCTION_TEST_PUBLIC", False):
		allowed = True
	else:
		token = (getattr(settings, "LIVE_AUCTION_TEST_TOKEN", "") or "").strip()
		allowed = bool(token) and request.GET.get("k") == token

	if not allowed:
		raise Http404()

	# Placeholder timing/data (replace later with real auction data)
	auction_end = timezone.now() + timedelta(hours=6)

	context = {
		"auction_end_iso": auction_end.isoformat(),
		# UI-only filter options (kept DB-free intentionally for this hidden test page)
		"emirate_options": [
			{"value": "abu-dhabi", "label_en": "Abu Dhabi", "label_ar": "أبوظبي"},
			{"value": "dubai", "label_en": "Dubai", "label_ar": "دبي"},
			{"value": "sharjah", "label_en": "Sharjah", "label_ar": "الشارقة"},
			{"value": "ajman", "label_en": "Ajman", "label_ar": "عجمان"},
			{"value": "ras-al-khaimah", "label_en": "Ras Al Khaimah", "label_ar": "رأس الخيمة"},
			{"value": "fujairah", "label_en": "Fujairah", "label_ar": "الفجيرة"},
			{"value": "umm-al-quwain", "label_en": "Umm Al Quwain", "label_ar": "أم القيوين"},
		],
		"lots": [
			{
				"lot": "01",
				"emirate": "Dubai",
				"code": "AA",
				"number": "777",
				"current": "85,000",
				"min_inc": "1,000",
				"bids": "66",
				"end_iso": auction_end.isoformat(),
			},
			{
				"lot": "02",
				"emirate": "Abu Dhabi",
				"code": "5",
				"number": "12345",
				"current": "12,000",
				"min_inc": "500",
				"bids": "29",
				"end_iso": auction_end.isoformat(),
			},
			{
				"lot": "03",
				"emirate": "Sharjah",
				"code": "12",
				"number": "9",
				"current": "250,000",
				"min_inc": "5,000",
				"bids": "14",
				"end_iso": auction_end.isoformat(),
			},
			{
				"lot": "04",
				"emirate": "Ajman",
				"code": "B",
				"number": "4040",
				"current": "3,400",
				"min_inc": "200",
				"bids": "2",
				"end_iso": auction_end.isoformat(),
			},
		],
	}

	response = render(request, "plates/live_auction_test.html", context)
	response["X-Robots-Tag"] = "noindex, nofollow"
	return response


def _get_or_create_live_session(user):
	session, _ = LiveBroadcastSession.objects.get_or_create(user=user)
	return session


def _timer_display_remaining_seconds(ends_at, now=None):
	"""Ceil-based remaining seconds for active deadlines (avoids starting at N-1)."""
	if not ends_at:
		return 0
	now = now or timezone.now()
	secs = (ends_at - now).total_seconds()
	if secs <= 0:
		return 0
	return int(math.ceil(secs))


def _serialize_live_session(session, *, include_operator_token=False, queue_page=1, queue_page_size=15):
	"""Serialize live session for clients.

	``include_operator_token`` must stay False for all API JSON responses.
	Admin/operator UIs receive the token only via dedicated page context
	(control panel) or after proving ``?op=`` on the display page template.
	"""
	new_style = normalize_new_style(session.new_style if isinstance(session.new_style, dict) else {})
	paused_rem = new_style.get("timer_paused_remaining")
	remaining = 0
	timer_active = False
	now = timezone.now()
	if session.timer_ends_at:
		remaining = _timer_display_remaining_seconds(session.timer_ends_at, now=now)
		timer_active = remaining > 0
	elif paused_rem is not None:
		remaining = max(0, int(paused_rem))
	else:
		# Idle / reset: show configured duration (not 0)
		remaining = max(0, int(session.timer_seconds or 0))

	logo_url = session.logo.url if session.logo else ""
	price_str = ""
	if session.price is not None:
		if session.price == session.price.to_integral_value():
			price_str = str(int(session.price))
		else:
			price_str = str(session.price)

	queue = queue_services.serialize_queue(
		session, page=queue_page, page_size=queue_page_size
	)
	active_sold = False
	if session.active_queue_entry_id:
		try:
			active_sold = bool(session.active_queue_entry.is_sold)
		except LiveAuctionQueueEntry.DoesNotExist:
			active_sold = False

	# Keep imprint visual in sync with persisted sale on GET/refresh (no event bump).
	if isinstance(new_style, dict):
		# #region agent log
		try:
			_ns_imprint_before = bool(new_style.get("sold_imprint_active"))
			if _ns_imprint_before != bool(active_sold):
				import json as _json, time as _time
				from pathlib import Path as _Path
				_payload = {
					"sessionId": "ddcc38",
					"runId": "pre-fix",
					"hypothesisId": "A",
					"location": "plates/views.py:_serialize_live_session",
					"message": "serialize overwrites imprint from active_sold",
					"data": {
						"active_id": session.active_queue_entry_id,
						"ns_imprint_before": _ns_imprint_before,
						"active_sold": bool(active_sold),
					},
					"timestamp": int(_time.time() * 1000),
				}
				for _p in (
					_Path(r"d:\Alkhtm_alawal\h3auctions\.cursor\debug-ddcc38.log"),
					_Path(settings.BASE_DIR) / ".cursor" / "debug-ddcc38.log",
					_Path("/tmp/debug-ddcc38.log"),
				):
					try:
						_p.parent.mkdir(parents=True, exist_ok=True)
						with _p.open("a", encoding="utf-8") as _fh:
							_fh.write(_json.dumps(_payload, ensure_ascii=True) + "\n")
						break
					except Exception:
						continue
		except Exception:
			pass
		# #endregion
		new_style = dict(new_style)
		new_style["sold_imprint_active"] = bool(active_sold)

	payload = {
		"plate_type": session.plate_type,
		"code": session.code,
		"number": session.number,
		"phone_number": session.phone_number or "",
		"price": price_str,
		"message": session.message,
		"alert_message": session.alert_message,
		"event_title": session.event_title,
		"logo_url": logo_url,
		"timer_seconds": session.timer_seconds,
		"timer_remaining_seconds": remaining,
		"timer_active": timer_active,
		"timer_ends_at": session.timer_ends_at.isoformat() if session.timer_ends_at else None,
		"timer_paused_remaining": paused_rem,
		"live_text_line1": new_style.get("live_text_line1") or "",
		"live_text_line2": new_style.get("live_text_line2") or "",
		"live_text_rev": int(new_style.get("live_text_rev") or 0),
		"display_token": str(session.display_token),
		"new_style_display_token": str(session.new_style_display_token),
		"sold_event_id": session.sold_event_id,
		"sold_event_at": session.sold_event_at.isoformat() if session.sold_event_at else "",
		"sold_style": session.sold_style or LiveBroadcastSession.SOLD_STYLE_CONFETTI,
		"sold_name": session.sold_name or "",
		"tiktok_brand_mode": session.tiktok_brand_mode or LiveBroadcastSession.TIKTOK_BRAND_LOGO,
		"header_logo_visible": session.header_logo_visible,
		"new_style": new_style,
		"server_now": timezone.now().isoformat(),
		"active_queue_entry_id": session.active_queue_entry_id,
		"active_queue_entry_sold": active_sold,
		"queue": queue,
	}
	if include_operator_token:
		payload["operator_token"] = str(session.operator_token)
	return payload


def _parse_operator_token(request, data=None):
	raw = None
	if isinstance(data, dict):
		raw = data.get("operator_token")
	if not raw:
		raw = request.headers.get("X-H2-Operator-Token") or request.GET.get("op")
	if not raw:
		return None
	try:
		import uuid as _uuid

		return _uuid.UUID(str(raw))
	except (ValueError, TypeError, AttributeError):
		return None


def _get_session_for_write(request, data=None):
	"""Superuser session or matching operator_token. Returns (session, error_response)."""
	if request.user.is_authenticated and request.user.is_superuser:
		return _get_or_create_live_session(request.user), None
	op = _parse_operator_token(request, data)
	if op:
		try:
			return LiveBroadcastSession.objects.get(operator_token=op), None
		except LiveBroadcastSession.DoesNotExist:
			pass
	return None, JsonResponse({"error": "Unauthorized"}, status=403)


def _get_session_by_display_token(token):
	"""Resolve session by Classic/TikTok token or New Style token."""
	if not token:
		return None
	try:
		return LiveBroadcastSession.objects.get(display_token=token)
	except (LiveBroadcastSession.DoesNotExist, ValueError, TypeError):
		pass
	try:
		return LiveBroadcastSession.objects.get(new_style_display_token=token)
	except (LiveBroadcastSession.DoesNotExist, ValueError, TypeError):
		return None


def _get_session_for_api(request):
	token = request.GET.get("token") or request.POST.get("token")
	if request.user.is_authenticated and request.user.is_superuser:
		return _get_or_create_live_session(request.user)
	op = _parse_operator_token(request)
	if op:
		try:
			return LiveBroadcastSession.objects.get(operator_token=op)
		except LiveBroadcastSession.DoesNotExist:
			pass
	return _get_session_by_display_token(token)


@method_decorator(live_auction_enabled, name="dispatch")
class LiveLoginView(LoginView):
	template_name = "plates/live_login.html"
	redirect_authenticated_user = True

	def get_success_url(self):
		return "/live/"


@live_auction_enabled
@superuser_required
def live_control(request):
	session = _get_or_create_live_session(request.user)
	classic_token = session.display_token
	new_style_token = session.new_style_display_token
	context = {
		"session": session,
		"display_url": request.build_absolute_uri(reverse("live_display", kwargs={"token": classic_token})),
		"display_new_url": request.build_absolute_uri(
			reverse("live_display_new", kwargs={"token": new_style_token})
		),
		"display_tiktok_url": request.build_absolute_uri(
			reverse("live_display_tiktok", kwargs={"token": classic_token})
		),
		"v4_enabled": getattr(settings, "LIVE_V4_ENABLED", True),
		"display_v4_url": request.build_absolute_uri(
			reverse("live_display_v4", kwargs={"token": classic_token})
		),
	}
	return render(request, "plates/live_hub.html", context)


def _live_control_panel_context(request, mode):
	session = _get_or_create_live_session(request.user)
	classic_token = session.display_token
	new_style_token = session.new_style_display_token
	urls = {
		"classic": request.build_absolute_uri(reverse("live_display", kwargs={"token": classic_token})),
		"new": request.build_absolute_uri(reverse("live_display_new", kwargs={"token": new_style_token})),
		"tiktok": request.build_absolute_uri(
			reverse("live_display_tiktok", kwargs={"token": classic_token})
		),
	}
	titles = {
		"classic": "Classic display control",
		"new": "New style display control",
		"tiktok": "TikTok display control",
	}
	return {
		"session": session,
		"control_mode": mode,
		"control_title": titles[mode],
		"display_url": urls[mode],
		"display_url_classic": urls["classic"],
		"display_url_new": urls["new"],
		"display_url_tiktok": urls["tiktok"],
		"plate_types": LiveBroadcastSession.PLATE_TYPE_CHOICES,
		"timer_mins": session.timer_seconds // 60,
		"timer_secs": session.timer_seconds % 60,
		"state_json": json.dumps(_serialize_live_session(session)),
		"show_event_title": mode == "new",
		"show_tiktok_brand": mode == "tiktok",
		"show_logo_upload": mode in ("new", "tiktok"),
		"show_header_logo_toggle": mode == "new",
		"show_new_style_v2": mode == "new",
		"new_style": normalize_new_style(session.new_style if isinstance(session.new_style, dict) else {}),
	}


@live_auction_enabled
@superuser_required
def live_control_classic(request):
	return render(request, "plates/live_control_panel.html", _live_control_panel_context(request, "classic"))


@live_auction_enabled
@superuser_required
def live_control_new(request):
	return render(request, "plates/live_control_panel.html", _live_control_panel_context(request, "new"))


@live_auction_enabled
@superuser_required
def live_control_tiktok(request):
	return render(request, "plates/live_control_panel.html", _live_control_panel_context(request, "tiktok"))


@live_auction_enabled
def live_display(request, token):
	try:
		session = LiveBroadcastSession.objects.get(display_token=token)
	except LiveBroadcastSession.DoesNotExist:
		raise Http404()
	context = {
		"token": str(token),
		"state_json": json.dumps(_serialize_live_session(session)),
	}
	response = render(request, "plates/live_display.html", context)
	response["X-Robots-Tag"] = "noindex, nofollow"
	return response


@live_auction_enabled
def live_display_new(request, token):
	try:
		session = LiveBroadcastSession.objects.get(new_style_display_token=token)
	except (LiveBroadcastSession.DoesNotExist, ValueError, TypeError):
		raise Http404()
	# Non-destructive layout review: ?m1_preview=1 or ?layout_preview=1
	preview_raw = (
		request.GET.get("m1_preview")
		or request.GET.get("layout_preview")
		or ""
	).strip().lower()
	m1_preview = preview_raw in {"1", "true", "yes", "on"}
	context = {
		"token": str(session.new_style_display_token),
		"state_json": json.dumps(_serialize_live_session(session)),
		"m1_preview": m1_preview,
	}
	response = render(request, "plates/live_display_new.html", context)
	response["X-Robots-Tag"] = "noindex, nofollow"
	return response


@live_auction_enabled
def live_display_tiktok(request, token):
	try:
		session = LiveBroadcastSession.objects.get(display_token=token)
	except LiveBroadcastSession.DoesNotExist:
		raise Http404()
	context = {
		"token": str(token),
		"state_json": json.dumps(_serialize_live_session(session)),
	}
	response = render(request, "plates/live_display_tiktok.html", context)
	response["X-Robots-Tag"] = "noindex, nofollow"
	return response


def _v4_enabled_or_404():
	if not getattr(settings, "LIVE_V4_ENABLED", True):
		raise Http404()


@live_auction_enabled
@superuser_required
@ensure_csrf_cookie
def live_control_v4(request):
	_v4_enabled_or_404()
	session = _get_or_create_live_session(request.user)
	token = session.display_token
	display_url = request.build_absolute_uri(reverse("live_display_v4", kwargs={"token": token}))
	operator_display_url = f"{display_url}?op={session.operator_token}"
	context = {
		"session": session,
		"token": str(token),
		"display_url": display_url,
		"operator_display_url": operator_display_url,
		# API-shaped state never carries operator_token; Admin gets it only via
		# dedicated page context (operator_display_url / template operatorToken).
		"state_json": json.dumps(
			_serialize_live_session(session, include_operator_token=False)
		),
		"state_api_url": reverse("live_state_api"),
		"queue_api_url": reverse("live_queue_api"),
		"static_v4_base": settings.STATIC_URL.rstrip("/") + "/live_v4/",
	}
	return render(request, "plates/live_control_v4.html", context)


@live_auction_enabled
@ensure_csrf_cookie
def live_display_v4(request, token):
	_v4_enabled_or_404()
	try:
		session = LiveBroadcastSession.objects.get(display_token=token)
	except (LiveBroadcastSession.DoesNotExist, ValueError, TypeError):
		raise Http404()
	op = _parse_operator_token(request)
	# Public OBS URL (no ?op=): always read-only — even if admin is logged in.
	# Interactive chrome requires explicit ?op=<operator_token>.
	can_operate = bool(op and str(op) == str(session.operator_token))
	context = {
		"token": str(session.display_token),
		# Never embed operator_token inside state_json (poll/API shape).
		# Interactive pages receive it only via dedicated template field after ?op=.
		"state_json": json.dumps(
			_serialize_live_session(session, include_operator_token=False)
		),
		"state_api_url": reverse("live_state_api"),
		"queue_api_url": reverse("live_queue_api"),
		"static_v4_base": settings.STATIC_URL.rstrip("/") + "/live_v4/",
		"debug": request.GET.get("debug") in {"1", "true", "yes"},
		"can_operate": can_operate,
		"operator_token": str(session.operator_token) if can_operate else "",
	}
	response = render(request, "plates/live_display_v4.html", context)
	response["X-Robots-Tag"] = "noindex, nofollow"
	return response


@live_auction_enabled
@require_http_methods(["GET", "PATCH"])
def live_state_api(request):
	if request.method == "GET":
		session = _get_session_for_api(request)
		if not session:
			return JsonResponse({"error": "Unauthorized"}, status=403)
		try:
			q_page = int(request.GET.get("queue_page") or 1)
		except (TypeError, ValueError):
			q_page = 1
		try:
			q_size = int(request.GET.get("queue_page_size") or 15)
		except (TypeError, ValueError):
			q_size = 15
		# Never serialize operator_token on state GET — not for public OBS,
		# Admin cookies, or ?op= polls. Token stays in Admin page context / ?op= URL.
		return JsonResponse(
			_serialize_live_session(
				session,
				include_operator_token=False,
				queue_page=q_page,
				queue_page_size=q_size,
			)
		)

	try:
		data = json.loads(request.body.decode("utf-8") or "{}")
	except json.JSONDecodeError:
		return JsonResponse({"error": "Invalid JSON"}, status=400)

	session_auth, err = _get_session_for_write(request, data)
	if err:
		return err

	with transaction.atomic():
		session = (
			LiveBroadcastSession.objects.select_for_update()
			.filter(pk=session_auth.pk)
			.first()
		)
		if session is None:
			return JsonResponse({"error": "Unauthorized"}, status=403)

		prev_identity = plate_identity(session)
		prev_number = session.number or ""
		prev_phone = session.phone_number or ""
		edit_active = data.get("edit_active_queue")

		# Queue navigate / select via state API (atomic with plate fields)
		nav = data.get("queue_navigate")
		if nav:
			entry, nerr = queue_services.navigate(session, str(nav))
			if nerr and not entry:
				return JsonResponse({"error": nerr}, status=400)
			session.refresh_from_db()

		if data.get("queue_select_id"):
			try:
				sel_id = int(data["queue_select_id"])
			except (TypeError, ValueError):
				return JsonResponse({"error": "Invalid queue_select_id"}, status=400)
			entry, serr = queue_services.select_entry(session, sel_id)
			if serr:
				return JsonResponse({"error": serr}, status=400)
			session.refresh_from_db()

		# In-broadcast / control edit of active lot → queue entry when present
		if edit_active and isinstance(edit_active, dict):
			expected_id = edit_active.get("entry_id")
			if expected_id is not None:
				try:
					expected_id = int(expected_id)
				except (TypeError, ValueError):
					return JsonResponse({"error": "Invalid entry_id"}, status=400)
				if session.active_queue_entry_id != expected_id:
					return JsonResponse(
						{"error": "Active plate changed; edit cancelled"},
						status=409,
					)
			if session.active_queue_entry_id:
				entry, uerr = queue_services.update_entry(
					session, session.active_queue_entry_id, edit_active
				)
				if uerr:
					return JsonResponse({"error": uerr}, status=400)
			else:
				ensured = queue_services.ensure_active_from_session_lot(session)
				if ensured:
					entry, uerr = queue_services.update_entry(
						session, ensured.id, edit_active
					)
					if uerr:
						return JsonResponse({"error": uerr}, status=400)
				else:
					entry, aerr = queue_services.add_entry(session, edit_active)
					if aerr:
						return JsonResponse({"error": aerr}, status=400)
					queue_services.select_entry(session, entry.id)
			session.refresh_from_db()

		if "plate_type" in data:
			valid = {c[0] for c in LiveBroadcastSession.PLATE_TYPE_CHOICES}
			if data["plate_type"] in valid:
				session.plate_type = data["plate_type"]
		if "code" in data:
			session.code = str(data["code"])[:10]
		if "number" in data:
			session.number = str(data["number"])[:10]
		if "phone_number" in data:
			session.phone_number = str(data["phone_number"])[:30]
		if "message" in data:
			session.message = str(data["message"])[:500]
		if "alert_message" in data:
			session.alert_message = str(data["alert_message"])[:500]
		if "event_title" in data:
			session.event_title = str(data["event_title"])[:200]
		if "sold_name" in data:
			session.sold_name = str(data["sold_name"])[:120]
		if "tiktok_brand_mode" in data:
			allowed_brand = {c[0] for c in LiveBroadcastSession.TIKTOK_BRAND_CHOICES}
			if data["tiktok_brand_mode"] in allowed_brand:
				session.tiktok_brand_mode = data["tiktok_brand_mode"]
		if "header_logo_visible" in data:
			session.header_logo_visible = bool(data["header_logo_visible"])
		if "price" in data:
			raw = data["price"]
			if raw in (None, ""):
				session.price = None
			else:
				try:
					session.price = Decimal(str(raw).replace(",", ""))
				except (InvalidOperation, ValueError):
					pass
		if "timer_seconds" in data:
			try:
				session.timer_seconds = max(1, int(data["timer_seconds"]))
			except (TypeError, ValueError):
				pass
		# MIN button: always restart from exactly 60 seconds
		if data.get("min_timer") or data.get("restart_min_timer"):
			session.timer_seconds = 60
			ns_pre = normalize_new_style(session.new_style if isinstance(session.new_style, dict) else {})
			ns_pre["timer_paused_remaining"] = None
			session.new_style = ns_pre
			session.timer_ends_at = timezone.now() + timedelta(seconds=60)
		elif data.get("start_timer"):
			ns_pre = normalize_new_style(session.new_style if isinstance(session.new_style, dict) else {})
			ns_pre["timer_paused_remaining"] = None
			session.new_style = ns_pre
			# Fresh authoritative deadline from the latest configured duration
			session.timer_ends_at = timezone.now() + timedelta(seconds=int(session.timer_seconds))
		if data.get("pause_timer"):
			ns_pre = normalize_new_style(session.new_style if isinstance(session.new_style, dict) else {})
			if session.timer_ends_at:
				# Ceil so pause does not drop a displayed second to floor truncation
				rem = _timer_display_remaining_seconds(session.timer_ends_at)
				ns_pre["timer_paused_remaining"] = rem
				session.timer_ends_at = None
				session.new_style = ns_pre
		if data.get("resume_timer"):
			ns_pre = normalize_new_style(session.new_style if isinstance(session.new_style, dict) else {})
			rem = ns_pre.get("timer_paused_remaining")
			if rem is not None and int(rem) > 0:
				session.timer_ends_at = timezone.now() + timedelta(seconds=int(rem))
				ns_pre["timer_paused_remaining"] = None
				session.new_style = ns_pre
		if data.get("stop_timer") or data.get("reset_timer"):
			ns_pre = normalize_new_style(session.new_style if isinstance(session.new_style, dict) else {})
			ns_pre["timer_paused_remaining"] = None
			session.new_style = ns_pre
			session.timer_ends_at = None
		if data.get("clear_logo"):
			if session.logo:
				session.logo.delete(save=False)
				session.logo = None

		# SOLD / UNSOLD — persist queue sale first; never animate on persistence failure
		want_sold = bool(data.get("trigger_sold"))
		want_unsold = bool(data.get("clear_sold") or data.get("cancel_sold"))
		sale_already = False
		if want_sold and want_unsold:
			transaction.set_rollback(True)
			return JsonResponse(
				{"error": "Cannot SOLD and UNSOLD in the same request", "code": "CONFLICTING_SALE"},
				status=400,
			)
		if want_sold or want_unsold:
			entry, serr, smeta = queue_services.persist_sale_state(
				session,
				sold=want_sold,
				entry_id=data.get("queue_entry_id") or data.get("entry_id"),
			)
			if serr:
				transaction.set_rollback(True)
				status = 409 if smeta.get("code") == "AMBIGUOUS_QUEUE_MATCH" else 400
				return JsonResponse(
					{
						"error": serr,
						"code": smeta.get("code") or "SALE_PERSIST_FAILED",
					},
					status=status,
				)
			sale_already = bool(smeta.get("already"))
			session.refresh_from_db()
			if want_sold and not sale_already:
				session.sold_event_id = (session.sold_event_id or 0) + 1
				session.sold_event_at = timezone.now()
				style = data.get("sold_style") or LiveBroadcastSession.SOLD_STYLE_CONFETTI
				allowed = {choice[0] for choice in LiveBroadcastSession.SOLD_STYLE_CHOICES}
				session.sold_style = style if style in allowed else LiveBroadcastSession.SOLD_STYLE_CONFETTI
				if "sold_name" in data:
					session.sold_name = str(data["sold_name"])[:120]

		ns = apply_new_style_patch(session, data)
		identity_changed = plate_identity(session) != prev_identity
		if identity_changed:
			reset_aging_clock(ns)
			bump_event(ns, "aging_reset_event_id")
			ensure_aging_started(ns, session, force_now=True)
			# Stamp follows the active queue entry's persisted sale — never clear
			# blindly after select/navigate (would hide SOLD on redisplay).
			active_sold_now = False
			if session.active_queue_entry_id:
				try:
					active_sold_now = bool(session.active_queue_entry.is_sold)
				except LiveAuctionQueueEntry.DoesNotExist:
					active_sold_now = False
			ns["sold_imprint_active"] = active_sold_now
		if want_sold:
			ns["sold_imprint_active"] = True
		if want_unsold:
			ns["sold_imprint_active"] = False
		# Sync session lot fields onto active queue entry when lot patched without edit_active_queue
		lot_keys = {"plate_type", "code", "number", "phone_number"}
		if lot_keys & set(data.keys()) and not edit_active and session.active_queue_entry_id:
			queue_services.update_entry(
				session,
				session.active_queue_entry_id,
				{
					"plate_type": session.plate_type,
					"code": session.code,
					"number": session.number,
					"phone_number": session.phone_number,
				},
			)
		# Genuinely new registration digits → force visible (Admin Apply only; not every poll).
		# Explicit hide/drop/red in the same PATCH still wins.
		reg_number_changed = "number" in data and (session.number or "") != prev_number
		reg_phone_changed = "phone_number" in data and (session.phone_number or "") != prev_phone
		explicit_hide = bool(
			data.get("ns_hide_number") or data.get("ns_drop") or data.get("ns_char_red")
		)
		if (reg_number_changed or reg_phone_changed) and not explicit_hide:
			ns["number_visible"] = True
		# Always re-assign so JSONField dirty-tracking persists live_text changes
		session.new_style = ns

		session.save()

	# #region agent log
	if bool(data.get("trigger_sold")) or bool(data.get("clear_sold") or data.get("cancel_sold")):
		try:
			import json as _json, time as _time
			from pathlib import Path as _Path
			_payload = {
				"sessionId": "ddcc38",
				"runId": "pre-fix",
				"hypothesisId": "A",
				"location": "plates/views.py:live_state_api",
				"message": "after sold/unsold serialize inputs",
				"data": {
					"want_sold": bool(data.get("trigger_sold")),
					"want_unsold": bool(data.get("clear_sold") or data.get("cancel_sold")),
					"active_id": session.active_queue_entry_id,
					"ns_imprint": bool((session.new_style or {}).get("sold_imprint_active")),
				},
				"timestamp": int(_time.time() * 1000),
			}
			if session.active_queue_entry_id:
				try:
					_cached = bool(session.active_queue_entry.is_sold)
				except Exception as _exc:
					_cached = f"err:{_exc}"
				from .models import LiveAuctionQueueEntry as _QE
				_db = _QE.objects.filter(pk=session.active_queue_entry_id).values_list("is_sold", flat=True).first()
				_payload["data"]["cached_related_is_sold"] = _cached
				_payload["data"]["db_is_sold"] = _db
			for _p in (
				_Path(r"d:\Alkhtm_alawal\h3auctions\.cursor\debug-ddcc38.log"),
				_Path(settings.BASE_DIR) / ".cursor" / "debug-ddcc38.log",
				_Path("/tmp/debug-ddcc38.log"),
			):
				try:
					_p.parent.mkdir(parents=True, exist_ok=True)
					with _p.open("a", encoding="utf-8") as _fh:
						_fh.write(_json.dumps(_payload, ensure_ascii=True) + "\n")
					break
				except Exception:
					continue
		except Exception:
			pass
	# #endregion

	return JsonResponse(
		_serialize_live_session(session, include_operator_token=False)
	)


@live_auction_enabled
@ensure_csrf_cookie
@require_http_methods(["GET", "POST", "PATCH", "DELETE"])
def live_queue_api(request):
	"""Paginated queue CRUD for V4 control + authorized operators."""
	try:
		data = json.loads(request.body.decode("utf-8") or "{}") if request.body else {}
	except json.JSONDecodeError:
		return JsonResponse({"error": "Invalid JSON"}, status=400)

	if request.method == "GET":
		session = _get_session_for_api(request)
		if not session:
			return JsonResponse({"error": "Unauthorized"}, status=403)
		try:
			page = int(request.GET.get("page") or 1)
		except (TypeError, ValueError):
			page = 1
		try:
			page_size = int(request.GET.get("page_size") or 15)
		except (TypeError, ValueError):
			page_size = 15
		return JsonResponse(queue_services.serialize_queue(session, page=page, page_size=page_size))

	session_auth, err = _get_session_for_write(request, data)
	if err:
		return err

	with transaction.atomic():
		session = LiveBroadcastSession.objects.select_for_update().get(pk=session_auth.pk)

		if request.method == "POST":
			action = str(data.get("action") or "add").lower()
			if action == "add":
				entry, aerr = queue_services.add_entry(session, data)
				if aerr:
					return JsonResponse({"error": aerr}, status=400)
				body = queue_services.serialize_queue(session)
				body["entry"] = queue_services.serialize_entry(entry, session.active_queue_entry_id)
				return JsonResponse(body, status=201)
			if action == "reorder":
				ids = data.get("ordered_ids") or data.get("ids") or []
				rerr = queue_services.reorder_entries(session, ids)
				if rerr:
					return JsonResponse({"error": rerr}, status=400)
				return JsonResponse(queue_services.serialize_queue(session))
			if action == "select":
				try:
					eid = int(data.get("id") or data.get("entry_id"))
				except (TypeError, ValueError):
					return JsonResponse({"error": "id required"}, status=400)
				entry, serr = queue_services.select_entry(session, eid)
				if serr:
					return JsonResponse({"error": serr}, status=400)
				payload = _serialize_live_session(session, include_operator_token=False)
				return JsonResponse(payload)
			if action in ("navigate", "next", "prev", "previous"):
				direction = data.get("direction") or action
				if direction == "navigate":
					direction = data.get("direction") or "next"
				entry, nerr = queue_services.navigate(session, str(direction))
				if nerr and not entry:
					return JsonResponse({"error": nerr}, status=400)
				return JsonResponse(
					_serialize_live_session(session, include_operator_token=False)
				)
			if action in ("sold", "unsold", "set_sold"):
				sold = action == "sold" or (
					action == "set_sold" and bool(data.get("is_sold", True))
				)
				if action == "unsold":
					sold = False
				raw_eid = data.get("id") or data.get("entry_id")
				try:
					eid = int(raw_eid) if raw_eid not in (None, "") else None
				except (TypeError, ValueError):
					return JsonResponse({"error": "Invalid entry id", "code": "BAD_ENTRY_ID"}, status=400)
				entry, serr, smeta = queue_services.persist_sale_state(
					session, sold=sold, entry_id=eid
				)
				if serr:
					status = 409 if smeta.get("code") == "AMBIGUOUS_QUEUE_MATCH" else 400
					return JsonResponse(
						{"error": serr, "code": smeta.get("code") or "SALE_PERSIST_FAILED"},
						status=status,
					)
				ns = normalize_new_style(session.new_style if isinstance(session.new_style, dict) else {})
				if session.active_queue_entry_id == entry.id:
					if sold and not smeta.get("already"):
						session.sold_event_id = (session.sold_event_id or 0) + 1
						session.sold_event_at = timezone.now()
						ns["sold_imprint_active"] = True
					elif sold:
						ns["sold_imprint_active"] = True
					else:
						ns["sold_imprint_active"] = False
					session.new_style = ns
					session.save(
						update_fields=["sold_event_id", "sold_event_at", "new_style", "updated_at"]
					)
				return JsonResponse(
					_serialize_live_session(session, include_operator_token=False)
				)
			return JsonResponse({"error": "Unknown action"}, status=400)

		if request.method == "PATCH":
			try:
				eid = int(data.get("id") or data.get("entry_id"))
			except (TypeError, ValueError):
				return JsonResponse({"error": "id required"}, status=400)
			entry, uerr = queue_services.update_entry(session, eid, data)
			if uerr:
				return JsonResponse({"error": uerr}, status=400)
			return JsonResponse(
				{
					"entry": queue_services.serialize_entry(entry, session.active_queue_entry_id),
					"queue": queue_services.serialize_queue(session),
					"state": _serialize_live_session(session, include_operator_token=False),
				}
			)

		# DELETE
		try:
			eid = int(
				data.get("id")
				or data.get("entry_id")
				or request.GET.get("id")
			)
		except (TypeError, ValueError):
			return JsonResponse({"error": "id required"}, status=400)
		derr = queue_services.delete_entry(session, eid)
		if derr:
			return JsonResponse({"error": derr}, status=400)
		return JsonResponse(queue_services.serialize_queue(session))


@live_auction_enabled
@csrf_exempt
@require_http_methods(["POST"])
def live_debug_log_api(request):
	"""Temporary same-origin debug ingest for V4 UNSOLD investigation (session ddcc38)."""
	try:
		data = json.loads(request.body.decode("utf-8") or "{}")
	except json.JSONDecodeError:
		return JsonResponse({"error": "Invalid JSON"}, status=400)
	if data.get("sessionId") != "ddcc38":
		return JsonResponse({"error": "Unknown session"}, status=403)
	op = _parse_operator_token(request, data)
	tok = data.get("display_token") or request.headers.get("X-H2-Display-Token")
	ok = False
	if op:
		try:
			LiveBroadcastSession.objects.get(operator_token=op)
			ok = True
		except (LiveBroadcastSession.DoesNotExist, ValueError, TypeError):
			ok = False
	if not ok and tok:
		try:
			LiveBroadcastSession.objects.get(display_token=tok)
			ok = True
		except (LiveBroadcastSession.DoesNotExist, ValueError, TypeError):
			ok = False
	if not ok:
		return JsonResponse({"error": "Unauthorized"}, status=403)
	safe = {
		"sessionId": "ddcc38",
		"runId": data.get("runId") or "pre-fix",
		"hypothesisId": data.get("hypothesisId"),
		"location": data.get("location"),
		"message": data.get("message"),
		"data": data.get("data") if isinstance(data.get("data"), dict) else {},
		"timestamp": int(data.get("timestamp") or timezone.now().timestamp() * 1000),
		"source": "prod-api",
	}
	from pathlib import Path as _Path
	for _p in (
		_Path(settings.BASE_DIR) / ".cursor" / "debug-ddcc38.log",
		_Path("/tmp/debug-ddcc38.log"),
	):
		try:
			_p.parent.mkdir(parents=True, exist_ok=True)
			with _p.open("a", encoding="utf-8") as _fh:
				_fh.write(json.dumps(safe, ensure_ascii=True) + "\n")
			break
		except Exception:
			continue
	return JsonResponse({"ok": True})


@live_auction_enabled
@superuser_required
@require_http_methods(["POST", "DELETE"])
def live_logo_upload(request):
	session = _get_or_create_live_session(request.user)
	if request.method == "DELETE" or request.POST.get("clear_logo"):
		if session.logo:
			session.logo.delete(save=False)
			session.logo = None
			session.save(update_fields=["logo"])
		return JsonResponse(_serialize_live_session(session))
	if "logo" not in request.FILES:
		return JsonResponse({"error": "No logo file"}, status=400)
	session.logo = request.FILES["logo"]
	session.save()
	return JsonResponse(_serialize_live_session(session))

