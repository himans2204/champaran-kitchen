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
   *   - getPublicImageUrl() -> read-only safe URL resolver for thali-images
   *
   * IMPORTANT:
   *   - This module NEVER reads, writes, clears, or modifies localStorage.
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

  global.ChamparanOwnerApi = {
    TIMEZONE: TIMEZONE,
    IMAGE_BUCKET: IMAGE_BUCKET,
    loadDashboardData: loadDashboardData,
    saveMenu: saveMenu,
    saveSchedules: saveSchedules,
    getPublicImageUrl: getPublicImageUrl,
    dbTimeToUiTime: dbTimeToUiTime,
    buildSaveMenuPayload: buildSaveMenuPayload,
    buildSaveSchedulePayload: buildSaveSchedulePayload,
  };
})(window);
