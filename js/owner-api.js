(function (global) {
  "use strict";

  /* ==========================================================================
   * Champaran Kitchen — Owner Supabase API Adapter (Phase 2E.2 Stage 1)
   * --------------------------------------------------------------------------
   * Exposes window.ChamparanOwnerApi as the sole adapter between the owner
   * dashboard frontend model (ChamparanStore shape) and Supabase tables/RPCs:
   *   - loadDashboardData() -> Promise.all read of thalis, thali_contents,
   *                            thali_availability, service_schedules
   *   - saveMenu(thalis)    -> public.save_thali_menu(p_thalis)
   *   - saveSchedules(sched)-> public.save_service_schedules(p_lunch, p_dinner)
   *   - loadOrders(options) -> authenticated owner read of orders & order_items
   *                            (max 50 orders; hasMore is a conservative
   *                            length === limit heuristic and does not guarantee
   *                            another page exists)
   *   - updateOrderStatus() -> conditional owner update of order_status only
   *   - getPublicImageUrl() -> read-only safe URL resolver for thali-images
   *
   * IMPORTANT:
   *   - This module NEVER reads, writes, clears, or modifies localStorage or
   *     sessionStorage, and NEVER logs customer PII.
   *   - Payment status is read-only in Phase 2E.4C-1.
   *   - Image upload, replacement, and deletion are intentionally NOT
   *     implemented in Stage 1.
   * ========================================================================== */

  var TIMEZONE = "Asia/Kolkata";
  var IMAGE_BUCKET = "thali-images";

  var KNOWN_THALI_IDS = [
    "veg-thali",
    "egg-thali",
    "chicken-thali",
    "mutton-thali",
  ];
  var SEPARATE_CONTENT_IDS = {
    "veg-thali": true,
  };
  var VALID_AVAILABILITY = {
    available: true,
    sold_out: true,
  };
  var VALID_MANUAL_STATUS = {
    auto: true,
    closed: true,
  };

  var MIN_NAME_LENGTH = 2;
  var MAX_NAME_LENGTH = 80;
  var MAX_DESCRIPTION_LENGTH = 400;
  var MAX_CONTENT_ITEMS = 50;
  var MAX_CONTENT_LENGTH = 120;
  var MAX_IMAGE_PATH_LENGTH = 500;

  var TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$/;
  var PRICE_STRING_RE = /^(\d+(\.\d+)?|\.\d+)$/;
  var UNSAFE_SCHEME_RE = /^\s*(javascript|data|vbscript|file):/i;
  var HTTPS_URL_RE = /^https:\/\/[a-z0-9][a-z0-9.-]*(:[0-9]+)?(\/[^\s]*)?$/i;
  var RELATIVE_IMAGE_PATH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;

  /* --------------------------------------------------------------------------
   * Owner Orders constants (Phase 2E.4C-1)
   * Explicit column lists NEVER include idempotency_key or request_fingerprint.
   * -------------------------------------------------------------------------- */
  var DEFAULT_ORDERS_LIMIT = 50;
  var MAX_ORDERS_LIMIT = 50;

  var ORDER_STATUSES = Object.freeze([
    "pending",
    "confirmed",
    "preparing",
    "ready",
    "out_for_delivery",
    "completed",
    "cancelled",
  ]);
  var ACTIVE_ORDER_STATUSES = Object.freeze([
    "pending",
    "confirmed",
    "preparing",
    "ready",
    "out_for_delivery",
  ]);

  var VALID_ORDER_STATUS_MAP = Object.freeze({
    pending: true,
    confirmed: true,
    preparing: true,
    ready: true,
    out_for_delivery: true,
    completed: true,
    cancelled: true,
  });
  var VALID_ORDER_SERVICES = Object.freeze({
    lunch: true,
    dinner: true,
  });
  var VALID_ORDER_TYPES = Object.freeze({
    delivery: true,
    pickup: true,
  });
  var VALID_PAYMENT_PREFERENCES = Object.freeze({
    upi: true,
    cod: true,
  });
  var VALID_PAYMENT_STATUSES = Object.freeze({
    unpaid: true,
    pending_verification: true,
    paid: true,
    refunded: true,
  });
  var VALID_THALI_CATEGORIES = Object.freeze({
    veg: true,
    egg: true,
    chicken: true,
    mutton: true,
  });
  var ORDER_SERVICE_FILTERS = Object.freeze({
    all: true,
    lunch: true,
    dinner: true,
  });
  var ORDER_STATUS_FILTERS = Object.freeze({
    active: true,
    completed: true,
    cancelled: true,
    all: true,
  });

  var ORDER_SELECT_COLUMNS =
    "id, order_reference, service_id, order_status, customer_name, customer_mobile, order_type, delivery_address, special_instructions, payment_preference, payment_status, subtotal_inr, delivery_charge_inr, total_inr, timezone, placed_at, updated_at";
  var ORDER_ITEM_SELECT_COLUMNS =
    "id, order_id, thali_id, thali_name_snapshot, category_snapshot, unit_price_snapshot, quantity, line_total_snapshot, contents_snapshot";
  var ORDER_UPDATE_RETURN_COLUMNS =
    "id, order_reference, order_status, updated_at";

  var UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var NIL_UUID = "00000000-0000-0000-0000-000000000000";
  var ORDER_REF_RE = /^CK-\d{8}-[A-Z0-9]{6}$/;
  var INDIAN_MOBILE_RE = /^[6-9][0-9]{9}$/;
  var MONEY_STRING_RE = /^\d+(\.\d{1,2})?$/;
  var MAX_MONEY_INR = 99999999.99;
  var MAX_MONEY_PAISE = 9999999999; // PostgreSQL numeric(10, 2) max: 99,999,999.99
  var ISO_TIMESTAMP_RE =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2})(?::?(\d{2}))?)$/i;
  var MIN_CUSTOMER_NAME_LENGTH = 2;
  var MAX_CUSTOMER_NAME_LENGTH = 120;
  var MIN_DELIVERY_ADDRESS_LENGTH = 10;
  var MAX_DELIVERY_ADDRESS_LENGTH = 500;
  var MAX_INSTRUCTIONS_LENGTH = 500;
  var MIN_ITEM_QUANTITY = 1;
  var MAX_ITEM_QUANTITY = 25;

  var AUTH_EXPIRED_RE =
    /jwt expired|invalid jwt|not authenticated|auth session missing|token.*expired/i;
  var FORBIDDEN_RE =
    /permission denied|row-level security|not authorized|forbidden/i;
  var INVALID_TRANSITION_RE =
    /invalid (pickup |delivery )?order status|order is terminal|cannot enter out_for_delivery|historical order fields are immutable/i;
  var NETWORK_ERROR_RE =
    /failed to fetch|networkerror|network request failed|load failed|fetch failed|timeout|timed out|offline/i;

  function getClient() {
    var wrapper = global.ChamparanSupabase;
    if (!wrapper) return null;
    if (typeof wrapper.getClient === "function") {
      return wrapper.getClient() || null;
    }
    return wrapper.client || null;
  }

  function formatError(err, fallbackMessage) {
    if (typeof err === "string" && err.trim()) {
      return err.trim();
    }
    if (err && typeof err.message === "string" && err.message.trim()) {
      return err.message.trim();
    }
    return fallbackMessage || "Unexpected database error.";
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function isKnownThaliId(id) {
    return typeof id === "string" && KNOWN_THALI_IDS.indexOf(id) !== -1;
  }

  /* --------------------------------------------------------------------------
   * Time conversion helpers
   * -------------------------------------------------------------------------- */
  function dbTimeToUiTime(dbTime) {
    if (typeof dbTime !== "string") return "";
    var trimmed = dbTime.trim();
    if (!trimmed) return "";
    if (!TIME_RE.test(trimmed)) return "";
    return trimmed.slice(0, 5);
  }

  function timeToSeconds(timeStr) {
    var parts = timeStr.split(":");
    var hours = Number(parts[0]);
    var minutes = Number(parts[1]);
    var seconds = parts.length === 3 ? Number(parts[2]) : 0;
    return hours * 3600 + minutes * 60 + seconds;
  }

  function normalizeScheduleTime(value, label) {
    if (value === null || value === undefined) {
      return { ok: true, value: null };
    }
    if (typeof value !== "string") {
      return {
        ok: false,
        error: label + " must be a time string (HH:MM or HH:MM:SS) or null.",
      };
    }
    var trimmed = value.trim();
    if (trimmed === "") {
      return { ok: true, value: null };
    }
    if (!TIME_RE.test(trimmed)) {
      return {
        ok: false,
        error: label + " must be in HH:MM or HH:MM:SS format.",
      };
    }
    return { ok: true, value: trimmed };
  }

  /* --------------------------------------------------------------------------
   * Read-only Storage image URL helper
   * (Upload / replace / delete are intentionally NOT implemented in Stage 1.)
   * -------------------------------------------------------------------------- */
  function isSafeImagePath(imagePath) {
    if (typeof imagePath !== "string") return false;
    var trimmed = imagePath.trim();
    if (!trimmed || trimmed.length > MAX_IMAGE_PATH_LENGTH) return false;
    if (UNSAFE_SCHEME_RE.test(trimmed)) return false;
    if (HTTPS_URL_RE.test(trimmed)) return true;
    return (
      RELATIVE_IMAGE_PATH_RE.test(trimmed) && trimmed.indexOf("..") === -1
    );
  }

  function getPublicImageUrl(imagePath) {
    if (!isSafeImagePath(imagePath)) return null;
    var trimmed = imagePath.trim();
    if (HTTPS_URL_RE.test(trimmed)) {
      return trimmed;
    }
    var client = getClient();
    if (
      !client ||
      !client.storage ||
      typeof client.storage.from !== "function"
    ) {
      return null;
    }
    try {
      var res = client.storage.from(IMAGE_BUCKET).getPublicUrl(trimmed);
      if (
        res &&
        res.data &&
        typeof res.data.publicUrl === "string" &&
        res.data.publicUrl.trim()
      ) {
        return res.data.publicUrl.trim();
      }
      return null;
    } catch (_err) {
      return null;
    }
  }

  /* --------------------------------------------------------------------------
   * Price conversion helper
   * -------------------------------------------------------------------------- */
  function parsePriceInput(rawPrice, thaliId) {
    if (rawPrice === null) {
      return { ok: true, value: null };
    }
    if (typeof rawPrice === "number") {
      if (!Number.isFinite(rawPrice) || rawPrice < 0) {
        return {
          ok: false,
          error: thaliId + ": price must be a non-negative number or null.",
        };
      }
      return { ok: true, value: Math.round(rawPrice * 100) / 100 };
    }
    if (typeof rawPrice === "string") {
      var trimmed = rawPrice.trim();
      if (trimmed === "") {
        return { ok: true, value: null };
      }
      if (!PRICE_STRING_RE.test(trimmed)) {
        return {
          ok: false,
          error: thaliId + ": price must be a valid non-negative number or null.",
        };
      }
      var num = Number(trimmed);
      if (!Number.isFinite(num) || num < 0) {
        return {
          ok: false,
          error: thaliId + ": price must be a valid non-negative number or null.",
        };
      }
      return { ok: true, value: Math.round(num * 100) / 100 };
    }
    return {
      ok: false,
      error: thaliId + ": price must be a valid non-negative number or null.",
    };
  }

  /* --------------------------------------------------------------------------
   * Content list validator
   * -------------------------------------------------------------------------- */
  function validateContentList(list, label) {
    if (!Array.isArray(list)) {
      return { ok: false, error: label + " must be an array of strings." };
    }
    if (list.length > MAX_CONTENT_ITEMS) {
      return {
        ok: false,
        error: label + " cannot exceed " + MAX_CONTENT_ITEMS + " items.",
      };
    }
    var cleaned = [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      if (typeof item !== "string") {
        return {
          ok: false,
          error: label + ": each content item must be a string.",
        };
      }
      var trimmed = item.trim();
      if (trimmed.length < 1 || trimmed.length > MAX_CONTENT_LENGTH) {
        return {
          ok: false,
          error:
            label +
            ": each content item must be 1 to " +
            MAX_CONTENT_LENGTH +
            " characters.",
        };
      }
      cleaned.push(trimmed);
    }
    return { ok: true, items: cleaned };
  }

  /* --------------------------------------------------------------------------
   * Payload builders (pure functions, safe for unit testing)
   * -------------------------------------------------------------------------- */
  function buildSaveMenuPayload(thalis) {
    if (!Array.isArray(thalis) || thalis.length === 0 || thalis.length > 4) {
      return {
        ok: false,
        error: "thalis must be an array containing 1 to 4 thali entries.",
      };
    }

    var seenIds = {};
    var payload = [];

    for (var i = 0; i < thalis.length; i += 1) {
      var item = thalis[i];
      if (!isPlainObject(item)) {
        return { ok: false, error: "Each thali entry must be an object." };
      }

      var id = typeof item.id === "string" ? item.id.trim() : "";
      if (!isKnownThaliId(id)) {
        return { ok: false, error: "Unknown or invalid thali id: " + id + "." };
      }
      if (seenIds[id]) {
        return { ok: false, error: "Duplicate thali id in payload: " + id + "." };
      }
      seenIds[id] = true;

      if (typeof item.name !== "string") {
        return { ok: false, error: id + ": name must be a string." };
      }
      var name = item.name.trim();
      if (name.length < MIN_NAME_LENGTH || name.length > MAX_NAME_LENGTH) {
        return {
          ok: false,
          error:
            id +
            ": name must be between " +
            MIN_NAME_LENGTH +
            " and " +
            MAX_NAME_LENGTH +
            " characters.",
        };
      }

      var entry = {
        id: id,
        name: name,
      };

      // Preserve existing DB description when key is missing / undefined.
      if (hasOwn(item, "description") && item.description !== undefined) {
        if (item.description === null) {
          entry.description = null;
        } else if (typeof item.description === "string") {
          var description = item.description.trim();
          if (description.length > MAX_DESCRIPTION_LENGTH) {
            return {
              ok: false,
              error:
                id +
                ": description must be " +
                MAX_DESCRIPTION_LENGTH +
                " characters or fewer.",
            };
          }
          entry.description = description;
        } else {
          return {
            ok: false,
            error: id + ": description must be a string or null.",
          };
        }
      }

      // Convert price strings to number or null; omit when both keys undefined.
      var hasPrice = hasOwn(item, "price") && item.price !== undefined;
      var hasPriceInr =
        hasOwn(item, "price_inr") && item.price_inr !== undefined;
      if (hasPrice || hasPriceInr) {
        var rawPrice = hasPrice ? item.price : item.price_inr;
        var parsedPrice = parsePriceInput(rawPrice, id);
        if (!parsedPrice.ok) {
          return parsedPrice;
        }
        entry.price_inr = parsedPrice.value;
      }

      // Validate independent Lunch and Dinner availability
      if (!isPlainObject(item.availability)) {
        return {
          ok: false,
          error:
            id + ": availability object with lunch and dinner is required.",
        };
      }
      var lunchAvail = item.availability.lunch;
      var dinnerAvail = item.availability.dinner;
      if (
        typeof lunchAvail !== "string" ||
        !VALID_AVAILABILITY[lunchAvail] ||
        typeof dinnerAvail !== "string" ||
        !VALID_AVAILABILITY[dinnerAvail]
      ) {
        return {
          ok: false,
          error:
            id +
            ": lunch and dinner availability must be 'available' or 'sold_out'.",
        };
      }
      entry.availability = {
        lunch: lunchAvail,
        dinner: dinnerAvail,
      };

      // Preserve Veg (lunch/dinner) vs Egg/Chicken/Mutton (shared) scopes.
      // image_path is intentionally NOT included (untouched by save_thali_menu).
      if (SEPARATE_CONTENT_IDS[id]) {
        var cbs = isPlainObject(item.contentsByService)
          ? item.contentsByService
          : isPlainObject(item.contents_by_service)
            ? item.contents_by_service
            : null;
        if (!cbs) {
          return {
            ok: false,
            error:
              id +
              ": contentsByService object with lunch and dinner arrays is required.",
          };
        }
        var lunchContents = validateContentList(cbs.lunch, id + " (lunch)");
        if (!lunchContents.ok) return lunchContents;
        var dinnerContents = validateContentList(cbs.dinner, id + " (dinner)");
        if (!dinnerContents.ok) return dinnerContents;
        entry.contents_by_service = {
          lunch: lunchContents.items,
          dinner: dinnerContents.items,
        };
      } else {
        var rawShared = hasOwn(item, "sharedContents")
          ? item.sharedContents
          : item.shared_contents;
        var sharedContents = validateContentList(
          rawShared,
          id + " (shared contents)"
        );
        if (!sharedContents.ok) return sharedContents;
        entry.shared_contents = sharedContents.items;
      }

      payload.push(entry);
    }

    return { ok: true, payload: payload };
  }

  function buildSingleSchedulePayload(svc, label) {
    if (!isPlainObject(svc)) {
      return { ok: false, error: label + " schedule object is required." };
    }

    if (typeof svc.enabled !== "boolean") {
      return { ok: false, error: label + " enabled must be a boolean." };
    }

    var manualStatus = svc.manualStatus;
    if (typeof manualStatus !== "string" || !VALID_MANUAL_STATUS[manualStatus]) {
      return {
        ok: false,
        error: label + " manualStatus must be 'auto' or 'closed'.",
      };
    }

    var openParsed = normalizeScheduleTime(svc.openTime, label + " openTime");
    if (!openParsed.ok) return openParsed;
    var closeParsed = normalizeScheduleTime(svc.closeTime, label + " closeTime");
    if (!closeParsed.ok) return closeParsed;

    if (svc.enabled && (openParsed.value === null || closeParsed.value === null)) {
      return {
        ok: false,
        error:
          label +
          " is enabled, so both opening and closing times are required.",
      };
    }

    if (openParsed.value !== null && closeParsed.value !== null) {
      if (timeToSeconds(closeParsed.value) <= timeToSeconds(openParsed.value)) {
        return {
          ok: false,
          error: label + " closing time must be after its opening time.",
        };
      }
    }

    return {
      ok: true,
      payload: {
        enabled: svc.enabled,
        manual_status: manualStatus,
        open_time: openParsed.value,
        close_time: closeParsed.value,
      },
    };
  }

  function buildSaveSchedulePayload(schedule) {
    if (!isPlainObject(schedule)) {
      return { ok: false, error: "Schedule object is required." };
    }

    var lunchBuilt = buildSingleSchedulePayload(schedule.lunch, "Lunch");
    if (!lunchBuilt.ok) return lunchBuilt;

    var dinnerBuilt = buildSingleSchedulePayload(schedule.dinner, "Dinner");
    if (!dinnerBuilt.ok) return dinnerBuilt;

    var lunch = lunchBuilt.payload;
    var dinner = dinnerBuilt.payload;

    // Half-open overlap check [open, close); adjacent boundaries are allowed.
    if (lunch.enabled && dinner.enabled) {
      var lOpen = timeToSeconds(lunch.open_time);
      var lClose = timeToSeconds(lunch.close_time);
      var dOpen = timeToSeconds(dinner.open_time);
      var dClose = timeToSeconds(dinner.close_time);
      if (lOpen < dClose && dOpen < lClose) {
        return {
          ok: false,
          error:
            "Lunch (" +
            lunch.open_time.slice(0, 5) +
            "–" +
            lunch.close_time.slice(0, 5) +
            ") and Dinner (" +
            dinner.open_time.slice(0, 5) +
            "–" +
            dinner.close_time.slice(0, 5) +
            ") ordering windows overlap.",
        };
      }
    }

    return {
      ok: true,
      p_lunch: lunch,
      p_dinner: dinner,
    };
  }

  /* --------------------------------------------------------------------------
   * Normalization from DB rows to ChamparanStore frontend structure
   * -------------------------------------------------------------------------- */
  function latestTimestamp(timestamps) {
    var latestMs = null;
    var latestIso = null;
    for (var i = 0; i < timestamps.length; i += 1) {
      var ts = timestamps[i];
      if (typeof ts !== "string" || !ts.trim()) continue;
      var parsed = Date.parse(ts);
      if (!Number.isFinite(parsed)) continue;
      if (latestMs === null || parsed > latestMs) {
        latestMs = parsed;
        latestIso = ts;
      }
    }
    return latestIso;
  }

  function normalizeDashboardRows(
    thaliRows,
    contentRows,
    availabilityRows,
    scheduleRows
  ) {
    if (!Array.isArray(thaliRows) || thaliRows.length === 0) {
      return { ok: false, error: "No thalis were returned from Supabase." };
    }
    if (!Array.isArray(scheduleRows)) {
      return {
        ok: false,
        error: "No service schedules were returned from Supabase.",
      };
    }

    var contentsMap = {};
    var rowsOfContents = Array.isArray(contentRows) ? contentRows : [];
    for (var c = 0; c < rowsOfContents.length; c += 1) {
      var crow = rowsOfContents[c];
      if (!crow || typeof crow.thali_id !== "string") continue;
      if (!contentsMap[crow.thali_id]) {
        contentsMap[crow.thali_id] = { lunch: [], dinner: [], shared: [] };
      }
      var scope = crow.service_scope;
      var itemName =
        typeof crow.item_name === "string" ? crow.item_name.trim() : "";
      if (!itemName) continue;
      if (scope === "lunch" || scope === "dinner" || scope === "shared") {
        contentsMap[crow.thali_id][scope].push(itemName);
      }
    }

    var availMap = {};
    var rowsOfAvail = Array.isArray(availabilityRows) ? availabilityRows : [];
    var allTimestamps = [];
    for (var a = 0; a < rowsOfAvail.length; a += 1) {
      var arow = rowsOfAvail[a];
      if (!arow || typeof arow.thali_id !== "string") continue;
      if (!availMap[arow.thali_id]) {
        availMap[arow.thali_id] = {};
      }
      if (arow.service_id === "lunch" || arow.service_id === "dinner") {
        availMap[arow.thali_id][arow.service_id] =
          arow.status === "sold_out" ? "sold_out" : "available";
      }
      if (arow.updated_at) allTimestamps.push(arow.updated_at);
    }

    var thalis = [];
    for (var t = 0; t < thaliRows.length; t += 1) {
      var trow = thaliRows[t];
      if (!trow || !isKnownThaliId(trow.id)) continue;
      if (trow.updated_at) allTimestamps.push(trow.updated_at);

      var rawPrice = trow.price_inr;
      var parsedPrice = null;
      if (rawPrice !== null && rawPrice !== undefined && rawPrice !== "") {
        var numPrice = Number(rawPrice);
        if (Number.isFinite(numPrice) && numPrice >= 0) {
          parsedPrice = Math.round(numPrice * 100) / 100;
        }
      }

      var rawImagePath =
        typeof trow.image_path === "string" && trow.image_path.trim()
          ? trow.image_path.trim()
          : null;
      var avail = availMap[trow.id] || {};
      var thaliContents = contentsMap[trow.id] || {
        lunch: [],
        dinner: [],
        shared: [],
      };
      var hasSeparate = Boolean(trow.has_separate_service_contents);

      var normalizedThali = {
        id: trow.id,
        category: trow.category,
        name: typeof trow.name === "string" ? trow.name.trim() : "",
        description:
          typeof trow.description === "string" ? trow.description.trim() : "",
        hasSeparateServiceContents: hasSeparate,
        price: parsedPrice,
        imageSrc: getPublicImageUrl(rawImagePath),
        imagePath: rawImagePath,
        imagePlaceholderPath:
          typeof trow.image_placeholder_path === "string"
            ? trow.image_placeholder_path
            : "",
        availability: {
          lunch: avail.lunch === "sold_out" ? "sold_out" : "available",
          dinner: avail.dinner === "sold_out" ? "sold_out" : "available",
        },
      };

      if (hasSeparate) {
        normalizedThali.contentsByService = {
          lunch: thaliContents.lunch,
          dinner: thaliContents.dinner,
        };
      } else {
        normalizedThali.sharedContents = thaliContents.shared;
      }

      thalis.push(normalizedThali);
    }

    if (thalis.length !== 4) {
      return {
        ok: false,
        error: "Expected 4 thali records from Supabase, received " + thalis.length + ".",
      };
    }

    var schedule = {};
    for (var s = 0; s < scheduleRows.length; s += 1) {
      var srow = scheduleRows[s];
      if (!srow) continue;
      if (srow.service_id !== "lunch" && srow.service_id !== "dinner") continue;
      if (srow.updated_at) allTimestamps.push(srow.updated_at);
      schedule[srow.service_id] = {
        id: srow.service_id,
        label:
          typeof srow.label === "string" && srow.label.trim()
            ? srow.label.trim()
            : srow.service_id === "lunch"
              ? "Lunch"
              : "Dinner",
        enabled: Boolean(srow.enabled),
        manualStatus: srow.manual_status === "closed" ? "closed" : "auto",
        openTime: dbTimeToUiTime(srow.open_time),
        closeTime: dbTimeToUiTime(srow.close_time),
      };
    }

    if (!schedule.lunch || !schedule.dinner) {
      return {
        ok: false,
        error: "Expected both lunch and dinner schedule rows from Supabase.",
      };
    }

    return {
      ok: true,
      data: {
        meta: {
          timezone: TIMEZONE,
          updatedAt: latestTimestamp(allTimestamps),
          source: "supabase",
        },
        thalis: thalis,
        schedule: {
          lunch: schedule.lunch,
          dinner: schedule.dinner,
        },
      },
    };
  }

  /* --------------------------------------------------------------------------
   * Public Async API Methods
   * -------------------------------------------------------------------------- */
  async function loadDashboardData() {
    var client = getClient();
    if (!client) {
      return {
        ok: false,
        error: "Supabase client is not configured or unavailable.",
      };
    }

    try {
      var results = await Promise.all([
        client
          .from("thalis")
          .select(
            "id, category, name, description, has_separate_service_contents, price_inr, image_path, image_placeholder_path, sort_order, updated_at"
          )
          .order("sort_order", { ascending: true }),
        client
          .from("thali_contents")
          .select(
            "id, thali_id, service_scope, item_name, sort_order, created_at"
          )
          .order("sort_order", { ascending: true })
          .order("created_at", { ascending: true }),
        client
          .from("thali_availability")
          .select("thali_id, service_id, status, updated_at"),
        client
          .from("service_schedules")
          .select(
            "service_id, label, enabled, manual_status, open_time, close_time, timezone, updated_at"
          ),
      ]);

      var thalisRes = results[0];
      var contentsRes = results[1];
      var availRes = results[2];
      var schedulesRes = results[3];

      if (thalisRes.error) {
        return {
          ok: false,
          error: "Failed to load thalis: " + formatError(thalisRes.error),
        };
      }
      if (contentsRes.error) {
        return {
          ok: false,
          error:
            "Failed to load thali contents: " + formatError(contentsRes.error),
        };
      }
      if (availRes.error) {
        return {
          ok: false,
          error:
            "Failed to load thali availability: " + formatError(availRes.error),
        };
      }
      if (schedulesRes.error) {
        return {
          ok: false,
          error:
            "Failed to load service schedules: " +
            formatError(schedulesRes.error),
        };
      }

      return normalizeDashboardRows(
        thalisRes.data,
        contentsRes.data,
        availRes.data,
        schedulesRes.data
      );
    } catch (err) {
      return {
        ok: false,
        error:
          "Failed to load dashboard data: " +
          formatError(err, "Network or client error."),
      };
    }
  }

  async function saveMenu(thalis) {
    var built = buildSaveMenuPayload(thalis);
    if (!built.ok) {
      return built;
    }

    var client = getClient();
    if (!client) {
      return {
        ok: false,
        error: "Supabase client is not configured or unavailable.",
      };
    }

    try {
      var res = await client.rpc("save_thali_menu", {
        p_thalis: built.payload,
      });
      if (res.error) {
        return {
          ok: false,
          error: formatError(res.error, "Failed to save thali menu."),
        };
      }
      return { ok: true, data: res.data };
    } catch (err) {
      return {
        ok: false,
        error: formatError(err, "Failed to save thali menu."),
      };
    }
  }

  async function saveSchedules(schedule) {
    var built = buildSaveSchedulePayload(schedule);
    if (!built.ok) {
      return built;
    }

    var client = getClient();
    if (!client) {
      return {
        ok: false,
        error: "Supabase client is not configured or unavailable.",
      };
    }

    try {
      var res = await client.rpc("save_service_schedules", {
        p_lunch: built.p_lunch,
        p_dinner: built.p_dinner,
      });
      if (res.error) {
        return {
          ok: false,
          error: formatError(res.error, "Failed to save service schedules."),
        };
      }
      return { ok: true, data: res.data };
    } catch (err) {
      return {
        ok: false,
        error: formatError(err, "Failed to save service schedules."),
      };
    }
  }

  /* --------------------------------------------------------------------------
   * Owner Orders helpers & API (Phase 2E.4C-1)
   * Payment status is strictly read-only in this phase.
   * -------------------------------------------------------------------------- */
  function isValidUuid(value) {
    if (typeof value !== "string") return false;
    var trimmed = value.trim();
    if (!UUID_RE.test(trimmed)) return false;
    return trimmed.toLowerCase() !== NIL_UUID;
  }

  function codePointLength(value) {
    return Array.from(value).length;
  }

  function parseNonNegativeMoneyPaise(value) {
    var text = "";
    if (typeof value === "number") {
      if (!Number.isFinite(value) || value < 0 || value > MAX_MONEY_INR) {
        return null;
      }
      text = String(value);
    } else if (typeof value === "string") {
      text = value.trim();
    } else {
      return null;
    }

    if (!MONEY_STRING_RE.test(text)) {
      return null;
    }

    var parts = text.split(".");
    var normalizedWhole = parts[0].replace(/^0+/, "") || "0";
    // numeric(10, 2) allows at most 8 integer digits (99,999,999)
    if (normalizedWhole.length > 8) {
      return null;
    }

    var wholeNum = Number(normalizedWhole);
    if (!Number.isSafeInteger(wholeNum)) {
      return null;
    }

    var fracStr = parts.length === 2 ? parts[1] : "";
    var paiseFrac = 0;
    if (fracStr.length === 1) {
      paiseFrac = Number(fracStr) * 10;
    } else if (fracStr.length === 2) {
      paiseFrac = Number(fracStr);
    }

    var totalPaise = wholeNum * 100 + paiseFrac;
    if (
      !Number.isSafeInteger(totalPaise) ||
      totalPaise < 0 ||
      totalPaise > MAX_MONEY_PAISE
    ) {
      return null;
    }
    return totalPaise;
  }

  function isValidIsoTimestamp(value) {
    if (typeof value !== "string") return false;
    var trimmed = value.trim();
    var match = ISO_TIMESTAMP_RE.exec(trimmed);
    if (!match) return false;

    var year = Number(match[1]);
    var month = Number(match[2]);
    var day = Number(match[3]);
    var hour = Number(match[4]);
    var minute = Number(match[5]);
    var second = Number(match[6]);

    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      return false;
    }

    var dateCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      dateCheck.getUTCFullYear() !== year ||
      dateCheck.getUTCMonth() !== month - 1 ||
      dateCheck.getUTCDate() !== day
    ) {
      return false;
    }

    var tzPart = match[7];
    if (tzPart.toUpperCase() !== "Z") {
      var offHour = Number(match[9]);
      var offMin = match[10] !== undefined ? Number(match[10]) : 0;
      if (offHour > 23 || offMin > 59) return false;
      var normalizedTz =
        match[8] + match[9] + ":" + (match[10] !== undefined ? match[10] : "00");
      var normalized =
        trimmed.slice(0, trimmed.length - tzPart.length).replace(" ", "T") +
        normalizedTz;
      return Number.isFinite(Date.parse(normalized));
    }

    return Number.isFinite(Date.parse(trimmed.replace(" ", "T")));
  }

  function classifyOrderError(err, fallbackMessage, httpStatus) {
    var code = err && typeof err.code === "string" ? err.code.trim() : "";
    var status =
      typeof httpStatus === "number"
        ? httpStatus
        : err && typeof err.status === "number"
          ? err.status
          : null;
    var rawMsg = formatError(err, "");

    if (
      status === 401 ||
      code === "PGRST301" ||
      code === "401" ||
      AUTH_EXPIRED_RE.test(rawMsg)
    ) {
      return {
        ok: false,
        code: "auth_expired",
        error: "Your owner session has expired. Please sign in again.",
      };
    }

    if (
      status === 403 ||
      code === "42501" ||
      FORBIDDEN_RE.test(rawMsg)
    ) {
      return {
        ok: false,
        code: "forbidden",
        error:
          "You do not have permission to access or update orders. Please sign in with an active owner account.",
      };
    }

    if (INVALID_TRANSITION_RE.test(rawMsg)) {
      return {
        ok: false,
        code: "invalid_transition",
        error: rawMsg,
      };
    }

    if (NETWORK_ERROR_RE.test(rawMsg)) {
      return {
        ok: false,
        code: "network_error",
        error:
          "Unable to reach Supabase right now. Please check your connection and try again.",
      };
    }

    return {
      ok: false,
      code: "database_error",
      error: rawMsg || fallbackMessage || "Unexpected database error.",
    };
  }

  function getAllowedNextOrderStatuses(currentStatus, orderType) {
    if (
      typeof currentStatus !== "string" ||
      !VALID_ORDER_STATUS_MAP[currentStatus]
    ) {
      return [];
    }

    var hasOrderType = orderType !== undefined && orderType !== null;
    if (hasOrderType && (typeof orderType !== "string" || !VALID_ORDER_TYPES[orderType])) {
      return [];
    }

    if (currentStatus === "pending") {
      return ["confirmed", "cancelled"];
    }
    if (currentStatus === "confirmed") {
      return ["preparing", "cancelled"];
    }
    if (currentStatus === "preparing") {
      return ["ready", "cancelled"];
    }
    if (currentStatus === "ready") {
      if (orderType === "delivery") {
        return ["out_for_delivery", "cancelled"];
      }
      if (orderType === "pickup") {
        return ["completed", "cancelled"];
      }
      // When orderType is omitted, allow branch candidates and let the DB
      // trigger enforce delivery-vs-pickup rules authoritatively.
      return ["out_for_delivery", "completed", "cancelled"];
    }
    if (currentStatus === "out_for_delivery") {
      if (orderType === "pickup") {
        return [];
      }
      return ["completed"];
    }
    // completed & cancelled are terminal
    return [];
  }

  function isValidOrderTransition(expectedStatus, nextStatus, orderType) {
    if (
      typeof expectedStatus !== "string" ||
      !VALID_ORDER_STATUS_MAP[expectedStatus]
    ) {
      return false;
    }
    if (
      typeof nextStatus !== "string" ||
      !VALID_ORDER_STATUS_MAP[nextStatus]
    ) {
      return false;
    }
    if (expectedStatus === nextStatus) {
      return false;
    }
    var allowed = getAllowedNextOrderStatuses(expectedStatus, orderType);
    return allowed.indexOf(nextStatus) !== -1;
  }

  function normalizeOrderFilters(options) {
    if (options === undefined || options === null) {
      return {
        ok: true,
        service: "all",
        status: "active",
        limit: DEFAULT_ORDERS_LIMIT,
      };
    }
    if (!isPlainObject(options)) {
      return {
        ok: false,
        code: "invalid_filter",
        error: "Order filter options must be an object.",
      };
    }

    var service = options.service === undefined ? "all" : options.service;
    if (typeof service !== "string" || !ORDER_SERVICE_FILTERS[service]) {
      return {
        ok: false,
        code: "invalid_filter",
        error: "Service filter must be 'all', 'lunch', or 'dinner'.",
      };
    }

    var status = options.status === undefined ? "active" : options.status;
    if (typeof status !== "string" || !ORDER_STATUS_FILTERS[status]) {
      return {
        ok: false,
        code: "invalid_filter",
        error:
          "Status filter must be 'active', 'completed', 'cancelled', or 'all'.",
      };
    }

    var limit =
      options.limit === undefined || options.limit === null
        ? DEFAULT_ORDERS_LIMIT
        : options.limit;
    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_ORDERS_LIMIT
    ) {
      return {
        ok: false,
        code: "invalid_filter",
        error:
          "Order limit must be an integer between 1 and " +
          MAX_ORDERS_LIMIT +
          ".",
      };
    }

    return {
      ok: true,
      service: service,
      status: status,
      limit: limit,
    };
  }

  function normalizeOrderItemRow(row, orderIdSet, seenItemIds) {
    if (!isPlainObject(row)) {
      return { ok: false, error: "Malformed order item record." };
    }
    if (!isValidUuid(row.id)) {
      return { ok: false, error: "Order item has an invalid id." };
    }
    var itemId = row.id.trim().toLowerCase();
    if (seenItemIds[itemId]) {
      return { ok: false, error: "Duplicate order item id returned." };
    }
    seenItemIds[itemId] = true;

    if (!isValidUuid(row.order_id)) {
      return { ok: false, error: "Order item has an invalid order_id." };
    }
    var orderId = row.order_id.trim().toLowerCase();
    if (!orderIdSet[orderId]) {
      return {
        ok: false,
        error: "Order item references an unexpected order.",
      };
    }

    var thaliId = null;
    if (row.thali_id !== null && row.thali_id !== undefined) {
      if (typeof row.thali_id !== "string" || !row.thali_id.trim()) {
        return { ok: false, error: "Order item has an invalid thali_id." };
      }
      thaliId = row.thali_id.trim();
    }

    if (
      typeof row.thali_name_snapshot !== "string" ||
      !row.thali_name_snapshot.trim()
    ) {
      return { ok: false, error: "Order item is missing a valid name." };
    }

    if (
      typeof row.category_snapshot !== "string" ||
      !VALID_THALI_CATEGORIES[row.category_snapshot]
    ) {
      return { ok: false, error: "Order item has an invalid category." };
    }

    var unitPricePaise = parseNonNegativeMoneyPaise(row.unit_price_snapshot);
    if (unitPricePaise === null) {
      return { ok: false, error: "Order item has an invalid unit price." };
    }

    if (
      typeof row.quantity !== "number" ||
      !Number.isInteger(row.quantity) ||
      row.quantity < MIN_ITEM_QUANTITY ||
      row.quantity > MAX_ITEM_QUANTITY
    ) {
      return { ok: false, error: "Order item has an invalid quantity." };
    }

    var lineTotalPaise = parseNonNegativeMoneyPaise(row.line_total_snapshot);
    var expectedLineTotalPaise = unitPricePaise * row.quantity;
    if (
      lineTotalPaise === null ||
      !Number.isSafeInteger(expectedLineTotalPaise) ||
      lineTotalPaise !== expectedLineTotalPaise
    ) {
      return { ok: false, error: "Order item total does not match price × quantity." };
    }

    if (!Array.isArray(row.contents_snapshot)) {
      return { ok: false, error: "Order item contents snapshot must be an array." };
    }
    var contents = [];
    for (var i = 0; i < row.contents_snapshot.length; i += 1) {
      var entry = row.contents_snapshot[i];
      if (typeof entry !== "string") {
        return {
          ok: false,
          error: "Order item contents snapshot must contain strings only.",
        };
      }
      var trimmedContent = entry.trim();
      if (trimmedContent) {
        contents.push(trimmedContent);
      }
    }

    return {
      ok: true,
      orderIdKey: orderId,
      lineTotalPaise: lineTotalPaise,
      item: {
        id: row.id.trim(),
        orderId: row.order_id.trim(),
        thaliId: thaliId,
        thaliName: row.thali_name_snapshot.trim(),
        category: row.category_snapshot,
        unitPriceInr: unitPricePaise / 100,
        quantity: row.quantity,
        lineTotalInr: lineTotalPaise / 100,
        contentsSnapshot: contents,
      },
    };
  }

  function normalizeOrderRows(orderRows, itemRows, maxLimit) {
    var effectiveLimit =
      typeof maxLimit === "number" && maxLimit >= 1 && maxLimit <= MAX_ORDERS_LIMIT
        ? maxLimit
        : MAX_ORDERS_LIMIT;

    if (!Array.isArray(orderRows)) {
      return {
        ok: false,
        code: "invalid_data",
        error: "Invalid orders payload returned from Supabase.",
      };
    }
    if (orderRows.length > effectiveLimit) {
      return {
        ok: false,
        code: "invalid_data",
        error:
          "Supabase returned more than the requested maximum of " +
          effectiveLimit +
          " orders.",
      };
    }
    if (orderRows.length === 0) {
      return { ok: true, orders: [] };
    }
    if (!Array.isArray(itemRows)) {
      return {
        ok: false,
        code: "invalid_data",
        error: "Invalid order items payload returned from Supabase.",
      };
    }

    var seenOrderIds = {};
    var seenOrderRefs = {};
    var itemsByOrderId = {};
    var subtotalPaiseByOrderId = {};
    var itemPaiseSumByOrderId = {};
    var normalizedOrders = [];

    for (var i = 0; i < orderRows.length; i += 1) {
      var row = orderRows[i];
      if (!isPlainObject(row)) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Malformed order record returned from Supabase.",
        };
      }
      if (!isValidUuid(row.id)) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid id.",
        };
      }
      var orderIdKey = row.id.trim().toLowerCase();
      if (seenOrderIds[orderIdKey]) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Duplicate order id returned from Supabase.",
        };
      }
      seenOrderIds[orderIdKey] = true;

      if (typeof row.order_reference !== "string") {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record is missing a valid order reference.",
        };
      }
      var orderRef = row.order_reference.trim();
      if (!ORDER_REF_RE.test(orderRef)) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid order reference format.",
        };
      }
      if (seenOrderRefs[orderRef]) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Duplicate order reference returned from Supabase.",
        };
      }
      seenOrderRefs[orderRef] = true;

      if (
        typeof row.service_id !== "string" ||
        !VALID_ORDER_SERVICES[row.service_id]
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid service.",
        };
      }
      if (
        typeof row.order_status !== "string" ||
        !VALID_ORDER_STATUS_MAP[row.order_status]
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid order status.",
        };
      }

      if (typeof row.customer_name !== "string") {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid customer name.",
        };
      }
      var customerName = row.customer_name.trim();
      if (
        codePointLength(customerName) < MIN_CUSTOMER_NAME_LENGTH ||
        codePointLength(row.customer_name) > MAX_CUSTOMER_NAME_LENGTH
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid customer name length.",
        };
      }

      if (
        typeof row.customer_mobile !== "string" ||
        !INDIAN_MOBILE_RE.test(row.customer_mobile.trim())
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid customer mobile number.",
        };
      }

      if (
        typeof row.order_type !== "string" ||
        !VALID_ORDER_TYPES[row.order_type]
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid order type.",
        };
      }

      if (row.order_type === "pickup" && row.order_status === "out_for_delivery") {
        return {
          ok: false,
          code: "invalid_data",
          error: "Pickup order cannot have status out_for_delivery.",
        };
      }

      var deliveryAddress = null;
      if (row.order_type === "delivery") {
        if (typeof row.delivery_address !== "string") {
          return {
            ok: false,
            code: "invalid_data",
            error: "Delivery order is missing a valid delivery address.",
          };
        }
        var trimmedAddress = row.delivery_address.trim();
        if (
          codePointLength(trimmedAddress) < MIN_DELIVERY_ADDRESS_LENGTH ||
          codePointLength(row.delivery_address) > MAX_DELIVERY_ADDRESS_LENGTH
        ) {
          return {
            ok: false,
            code: "invalid_data",
            error: "Delivery order has an invalid delivery address length.",
          };
        }
        deliveryAddress = trimmedAddress;
      } else if (row.delivery_address !== null) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Pickup order must have delivery_address set to null.",
        };
      }

      if (typeof row.special_instructions !== "string") {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has invalid special instructions.",
        };
      }
      if (codePointLength(row.special_instructions) > MAX_INSTRUCTIONS_LENGTH) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record special instructions exceed maximum length.",
        };
      }

      if (
        typeof row.payment_preference !== "string" ||
        !VALID_PAYMENT_PREFERENCES[row.payment_preference]
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid payment preference.",
        };
      }

      if (
        typeof row.payment_status !== "string" ||
        !VALID_PAYMENT_STATUSES[row.payment_status]
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an invalid payment status.",
        };
      }

      var subtotalPaise = parseNonNegativeMoneyPaise(row.subtotal_inr);
      var deliveryChargePaise = parseNonNegativeMoneyPaise(row.delivery_charge_inr);
      var totalPaise = parseNonNegativeMoneyPaise(row.total_inr);
      if (
        subtotalPaise === null ||
        deliveryChargePaise === null ||
        totalPaise === null
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has invalid monetary values.",
        };
      }
      if (deliveryChargePaise !== 0) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an unexpected non-zero delivery charge.",
        };
      }
      if (totalPaise !== subtotalPaise + deliveryChargePaise) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record total does not match subtotal + delivery charge.",
        };
      }

      if (row.timezone !== TIMEZONE) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has an unexpected timezone.",
        };
      }

      if (
        !isValidIsoTimestamp(row.placed_at) ||
        !isValidIsoTimestamp(row.updated_at)
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record has invalid timestamps.",
        };
      }

      itemsByOrderId[orderIdKey] = [];
      subtotalPaiseByOrderId[orderIdKey] = subtotalPaise;
      itemPaiseSumByOrderId[orderIdKey] = 0;
      normalizedOrders.push({
        id: row.id.trim(),
        orderReference: orderRef,
        serviceId: row.service_id,
        orderStatus: row.order_status,
        customerName: customerName,
        customerMobile: row.customer_mobile.trim(),
        orderType: row.order_type,
        deliveryAddress: deliveryAddress,
        specialInstructions: row.special_instructions,
        paymentPreference: row.payment_preference,
        paymentStatus: row.payment_status,
        subtotalInr: subtotalPaise / 100,
        deliveryChargeInr: deliveryChargePaise / 100,
        totalInr: totalPaise / 100,
        timezone: TIMEZONE,
        placedAt: row.placed_at,
        updatedAt: row.updated_at,
        items: itemsByOrderId[orderIdKey],
      });
    }

    var seenItemIds = {};
    for (var j = 0; j < itemRows.length; j += 1) {
      var parsedItem = normalizeOrderItemRow(
        itemRows[j],
        seenOrderIds,
        seenItemIds
      );
      if (!parsedItem.ok) {
        return {
          ok: false,
          code: "invalid_data",
          error: parsedItem.error,
        };
      }
      itemsByOrderId[parsedItem.orderIdKey].push(parsedItem.item);
      itemPaiseSumByOrderId[parsedItem.orderIdKey] += parsedItem.lineTotalPaise;
    }

    for (var k = 0; k < normalizedOrders.length; k += 1) {
      var ord = normalizedOrders[k];
      var ordKey = ord.id.toLowerCase();
      if (ord.items.length === 0) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order record is missing order item snapshots.",
        };
      }
      if (
        !Number.isSafeInteger(itemPaiseSumByOrderId[ordKey]) ||
        itemPaiseSumByOrderId[ordKey] !== subtotalPaiseByOrderId[ordKey]
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Order subtotal does not match the sum of its item snapshots.",
        };
      }
      ord.items.sort(function (a, b) {
        var ta = a.thaliId || "";
        var tb = b.thaliId || "";
        if (ta < tb) return -1;
        if (ta > tb) return 1;
        if (a.id < b.id) return -1;
        if (a.id > b.id) return 1;
        return 0;
      });
    }

    normalizedOrders.sort(function (a, b) {
      var diff = Date.parse(b.placedAt) - Date.parse(a.placedAt);
      if (diff !== 0) return diff;
      if (a.id < b.id) return 1;
      if (a.id > b.id) return -1;
      return 0;
    });

    return { ok: true, orders: normalizedOrders };
  }

  async function loadOrders(options) {
    var filters = normalizeOrderFilters(options);
    if (!filters.ok) {
      return filters;
    }

    var client = getClient();
    if (!client) {
      return {
        ok: false,
        code: "not_configured",
        error: "Supabase client is not configured or unavailable.",
      };
    }

    try {
      // Explicit column list: idempotency_key and request_fingerprint are excluded.
      var query = client
        .from("orders")
        .select(ORDER_SELECT_COLUMNS);

      if (filters.service !== "all") {
        query = query.eq("service_id", filters.service);
      }

      if (filters.status === "active") {
        query = query.in("order_status", ACTIVE_ORDER_STATUSES.slice());
      } else if (filters.status === "completed" || filters.status === "cancelled") {
        query = query.eq("order_status", filters.status);
      }

      query = query
        .order("placed_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(filters.limit);

      var ordersRes = await query;
      if (ordersRes.error) {
        return classifyOrderError(
          ordersRes.error,
          "Failed to load orders from Supabase.",
          ordersRes.status
        );
      }

      var rawOrders = Array.isArray(ordersRes.data) ? ordersRes.data : null;
      if (!rawOrders) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Invalid orders payload returned from Supabase.",
        };
      }

      if (rawOrders.length === 0) {
        return {
          ok: true,
          orders: [],
          hasMore: false,
        };
      }

      if (rawOrders.length > filters.limit) {
        return {
          ok: false,
          code: "invalid_data",
          error:
            "Supabase returned more than the requested maximum of " +
            filters.limit +
            " orders.",
        };
      }

      // Query order_items separately via explicit FK column (order_id) so we
      // never rely on guessed PostgREST nested relationship alias names.
      var orderIds = [];
      for (var i = 0; i < rawOrders.length; i += 1) {
        var row = rawOrders[i];
        if (!isPlainObject(row) || !isValidUuid(row.id)) {
          return {
            ok: false,
            code: "invalid_data",
            error: "Order record has an invalid id.",
          };
        }
        orderIds.push(row.id.trim());
      }

      var itemsRes = await client
        .from("order_items")
        .select(ORDER_ITEM_SELECT_COLUMNS)
        .in("order_id", orderIds);

      if (itemsRes.error) {
        return classifyOrderError(
          itemsRes.error,
          "Failed to load order items from Supabase.",
          itemsRes.status
        );
      }

      var normalized = normalizeOrderRows(rawOrders, itemsRes.data, filters.limit);
      if (!normalized.ok) {
        return normalized;
      }

      // Conservative heuristic only: because we strictly cap reads at
      // filters.limit (max 50) without fetching a 51st row, hasMore is true
      // whenever exactly filters.limit orders are returned and does not
      // guarantee that another page of orders exists.
      return {
        ok: true,
        orders: normalized.orders,
        hasMore: normalized.orders.length === filters.limit,
      };
    } catch (err) {
      return classifyOrderError(err, "Failed to load orders from Supabase.");
    }
  }

  async function updateOrderStatus(orderId, expectedStatus, nextStatus, orderType) {
    if (!isValidUuid(orderId)) {
      return {
        ok: false,
        code: "invalid_order_id",
        error: "Invalid order id.",
      };
    }
    var trimmedOrderId = orderId.trim();

    if (
      typeof expectedStatus !== "string" ||
      !VALID_ORDER_STATUS_MAP[expectedStatus]
    ) {
      return {
        ok: false,
        code: "invalid_status",
        error: "Invalid current order status.",
      };
    }

    if (
      typeof nextStatus !== "string" ||
      !VALID_ORDER_STATUS_MAP[nextStatus]
    ) {
      return {
        ok: false,
        code: "invalid_status",
        error: "Invalid target order status.",
      };
    }

    var hasOrderType = orderType !== undefined && orderType !== null;
    if (
      hasOrderType &&
      (typeof orderType !== "string" || !VALID_ORDER_TYPES[orderType])
    ) {
      return {
        ok: false,
        code: "invalid_order_type",
        error: "Order type must be 'delivery' or 'pickup'.",
      };
    }

    if (expectedStatus === nextStatus) {
      return {
        ok: false,
        code: "invalid_transition",
        error: "Target order status must differ from the current status.",
      };
    }

    if (!isValidOrderTransition(expectedStatus, nextStatus, orderType)) {
      return {
        ok: false,
        code: "invalid_transition",
        error:
          "Invalid order status transition: " +
          expectedStatus +
          " -> " +
          nextStatus +
          ".",
      };
    }

    var client = getClient();
    if (!client) {
      return {
        ok: false,
        code: "not_configured",
        error: "Supabase client is not configured or unavailable.",
      };
    }

    try {
      // Single conditional update touching ONLY order_status; never retried.
      // Database triggers remain authoritative for lifecycle and immutability.
      var res = await client
        .from("orders")
        .update({ order_status: nextStatus })
        .eq("id", trimmedOrderId)
        .eq("order_status", expectedStatus)
        .select(ORDER_UPDATE_RETURN_COLUMNS)
        .maybeSingle();

      if (res.error) {
        return classifyOrderError(
          res.error,
          "Failed to update order status.",
          res.status
        );
      }

      if (!res.data) {
        return {
          ok: false,
          code: "stale_state",
          error:
            "This order was already updated or is no longer available. Please refresh orders and try again.",
        };
      }

      var updated = res.data;
      if (
        !isPlainObject(updated) ||
        !isValidUuid(updated.id) ||
        updated.id.trim().toLowerCase() !== trimmedOrderId.toLowerCase() ||
        typeof updated.order_reference !== "string" ||
        !ORDER_REF_RE.test(updated.order_reference.trim()) ||
        updated.order_status !== nextStatus ||
        !isValidIsoTimestamp(updated.updated_at)
      ) {
        return {
          ok: false,
          code: "invalid_data",
          error: "Supabase returned an unexpected order update response.",
        };
      }

      return {
        ok: true,
        order: {
          id: updated.id.trim(),
          orderReference: updated.order_reference.trim(),
          orderStatus: updated.order_status,
          updatedAt: updated.updated_at,
        },
      };
    } catch (err) {
      return classifyOrderError(err, "Failed to update order status.");
    }
  }

  global.ChamparanOwnerApi = {
    TIMEZONE: TIMEZONE,
    IMAGE_BUCKET: IMAGE_BUCKET,
    ORDER_STATUSES: ORDER_STATUSES,
    ACTIVE_ORDER_STATUSES: ACTIVE_ORDER_STATUSES,
    DEFAULT_ORDERS_LIMIT: DEFAULT_ORDERS_LIMIT,
    MAX_ORDERS_LIMIT: MAX_ORDERS_LIMIT,
    ORDER_SELECT_COLUMNS: ORDER_SELECT_COLUMNS,
    ORDER_ITEM_SELECT_COLUMNS: ORDER_ITEM_SELECT_COLUMNS,
    loadDashboardData: loadDashboardData,
    saveMenu: saveMenu,
    saveSchedules: saveSchedules,
    loadOrders: loadOrders,
    updateOrderStatus: updateOrderStatus,
    isValidOrderTransition: isValidOrderTransition,
    getAllowedNextOrderStatuses: getAllowedNextOrderStatuses,
    normalizeOrderRows: normalizeOrderRows,
    getPublicImageUrl: getPublicImageUrl,
    dbTimeToUiTime: dbTimeToUiTime,
    buildSaveMenuPayload: buildSaveMenuPayload,
    buildSaveSchedulePayload: buildSaveSchedulePayload,
  };
})(window);
