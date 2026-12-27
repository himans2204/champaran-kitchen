(function () {
  "use strict";

  const Store = window.ChamparanStore;
  if (!Store) return;

  // Working draft state (initialized only after owner authentication succeeds)
  let draftState = Store.createDefaultState();
  let publishedState = Store.createDefaultState();
  let initialized = false;
  let listenersBound = false;
  let clockTimer = null;

  const feedbackBox = document.getElementById("owner-feedback");
  const menuErrorBox = document.getElementById("menu-validation-errors");
  const scheduleErrorBox = document.getElementById("schedule-validation-errors");
  const thaliListEl = document.getElementById("owner-thali-list");

  const statusBox = document.getElementById("owner-service-status");
  const statusLabel = document.getElementById("owner-status-label");
  const statusDetail = document.getElementById("owner-status-detail");
  const istClock = document.getElementById("owner-ist-clock");

  function showFeedback(message) {
    if (!feedbackBox) return;
    feedbackBox.textContent = message;
    feedbackBox.hidden = false;
  }

  function clearFeedback() {
    if (!feedbackBox) return;
    feedbackBox.hidden = true;
    feedbackBox.textContent = "";
  }

  function renderErrors(container, errors) {
    if (!container) return;
    if (!errors || errors.length === 0) {
      container.hidden = true;
      container.textContent = "";
      return;
    }
    container.textContent = "";
    const heading = document.createElement("strong");
    heading.textContent =
      errors.length === 1
        ? "Please fix this issue before publishing:"
        : "Please fix these issues before publishing:";
    const list = document.createElement("ul");
    errors.forEach(function (err) {
      const li = document.createElement("li");
      li.textContent = err;
      list.appendChild(li);
    });
    container.append(heading, list);
    container.hidden = false;
  }

  function updateStatusClock() {
    const status = Store.getServiceStatus(publishedState.schedule, new Date());
    if (istClock) {
      istClock.textContent = "IST: " + status.now.date + " " + status.now.timeHHMMSS;
    }
    if (!statusBox || !statusLabel || !statusDetail) return;

    statusBox.classList.toggle("is-open", status.isOpen);

    if (status.isOpen) {
      statusLabel.textContent = status.activeLabel + " Ordering Open";
      statusDetail.textContent =
        "Window: " +
        Store.formatTime12h(status.openTime) +
        " – " +
        Store.formatTime12h(status.closeTime) +
        " IST";
    } else {
      statusLabel.textContent = "Ordering Currently Closed";
      if (status.reason === "schedule_conflict") {
        statusDetail.textContent = "Schedule conflict detected — ordering paused.";
      } else if (status.reason === "not_configured") {
        statusDetail.textContent = "No active ordering window configured yet.";
      } else if (status.nextWindow) {
        statusDetail.textContent =
          "Next: " +
          status.nextWindow.label +
          " (" +
          Store.formatTime12h(status.nextWindow.openTime) +
          " – " +
          Store.formatTime12h(status.nextWindow.closeTime) +
          " IST)";
      } else if (status.reason === "manually_closed") {
        statusDetail.textContent = "Temporarily closed by owner.";
      } else {
        statusDetail.textContent = "Outside configured Lunch and Dinner hours.";
      }
    }
  }

  function getUnfinishedSummary(thali) {
    const missing = [];
    if (thali.price === null || thali.price === "" || thali.price === undefined) {
      missing.push("price not set");
    }
    if (thali.hasSeparateServiceContents) {
      if (thali.contentsByService.lunch.length === 0) missing.push("no lunch items");
      if (thali.contentsByService.dinner.length === 0) missing.push("no dinner items");
    } else if (thali.sharedContents.length === 0) {
      missing.push("no items listed");
    }
    if (!thali.imageSrc) {
      missing.push("placeholder photo");
    }
    return missing;
  }

  function buildContentsEditor(thali, scope, titleText) {
    const box = document.createElement("div");
    box.className = "contents-box";

    const heading = document.createElement("p");
    heading.className = "contents-box-title";
    heading.textContent = titleText;
    box.appendChild(heading);

    const getArray = function () {
      if (scope === "lunch") return thali.contentsByService.lunch;
      if (scope === "dinner") return thali.contentsByService.dinner;
      return thali.sharedContents;
    };

    const itemsContainer = document.createElement("div");
    box.appendChild(itemsContainer);

    function renderItems() {
      const items = getArray();
      itemsContainer.textContent = "";

      if (items.length === 0) {
        const empty = document.createElement("p");
        empty.className = "contents-empty";
        empty.textContent = "No items added yet.";
        itemsContainer.appendChild(empty);
        return;
      }

      const list = document.createElement("div");
      list.className = "contents-list";

      items.forEach(function (text, idx) {
        const row = document.createElement("div");
        row.className = "contents-item-row";

        const input = document.createElement("input");
        input.type = "text";
        input.className = "input";
        input.value = text;
        input.setAttribute("aria-label", titleText + " item " + (idx + 1));
        input.addEventListener("input", function () {
          getArray()[idx] = input.value;
        });

        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn-remove-item";
        removeBtn.textContent = "×";
        removeBtn.setAttribute(
          "aria-label",
          "Remove " + (text || "item") + " from " + titleText
        );
        removeBtn.addEventListener("click", function () {
          getArray().splice(idx, 1);
          renderItems();
          refreshUnfinishedPill(thali);
        });

        row.append(input, removeBtn);
        list.appendChild(row);
      });

      itemsContainer.appendChild(list);
    }

    const addRow = document.createElement("div");
    addRow.className = "contents-add-row";

    const addInput = document.createElement("input");
    addInput.type = "text";
    addInput.className = "input";
    addInput.placeholder = "Add food item...";
    addInput.setAttribute("aria-label", "New item for " + titleText);

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "btn-add-item";
    addBtn.textContent = "Add";

    function addItem() {
      const value = addInput.value.trim();
      if (!value) {
        addInput.focus();
        return;
      }
      getArray().push(value);
      addInput.value = "";
      renderItems();
      refreshUnfinishedPill(thali);
      addInput.focus();
    }

    addBtn.addEventListener("click", addItem);
    addInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        addItem();
      }
    });

    addRow.append(addInput, addBtn);
    box.appendChild(addRow);

    renderItems();
    return box;
  }

  function refreshUnfinishedPill(thali) {
    const pill = document.getElementById("unfinished-" + thali.id);
    if (!pill) return;
    const missing = getUnfinishedSummary(thali);
    if (missing.length === 0) {
      pill.hidden = true;
      pill.textContent = "";
    } else {
      pill.hidden = false;
      pill.textContent = "Unfinished: " + missing.join(" · ");
    }
  }

  function renderPhotoFrame(frameEl, thali) {
    frameEl.textContent = "";
    if (thali.imageSrc) {
      const img = document.createElement("img");
      img.src = thali.imageSrc;
      img.alt = thali.name;
      frameEl.appendChild(img);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "photo-placeholder photo-placeholder-compact";
      const lbl = document.createElement("p");
      lbl.className = "placeholder-label";
      lbl.textContent = "Placeholder photo";
      const code = document.createElement("p");
      code.className = "placeholder-meta";
      const c = document.createElement("code");
      c.textContent = thali.imagePlaceholderPath;
      code.appendChild(c);
      placeholder.append(lbl, code);
      frameEl.appendChild(placeholder);
    }
  }

  function renderMenuEditors() {
    if (!thaliListEl) return;
    thaliListEl.textContent = "";

    draftState.thalis.forEach(function (thali) {
      const card = document.createElement("article");
      card.className = "owner-thali-card";
      card.setAttribute("data-thali-id", thali.id);

      // Header
      const head = document.createElement("div");
      head.className = "owner-thali-head";

      const titleWrap = document.createElement("div");
      titleWrap.className = "owner-thali-title-wrap";

      const heading = document.createElement("h3");
      heading.className = "owner-thali-heading";

      const dot = document.createElement("span");
      dot.className = "cat-dot cat-dot-" + thali.category;
      dot.setAttribute("aria-hidden", "true");

      const headingText = document.createElement("span");
      headingText.id = "heading-text-" + thali.id;
      headingText.textContent = thali.name;

      heading.append(dot, headingText);

      const unfinishedPill = document.createElement("span");
      unfinishedPill.className = "unfinished-pill";
      unfinishedPill.id = "unfinished-" + thali.id;

      titleWrap.append(heading, unfinishedPill);

      // Independent Lunch & Dinner availability controls
      const availPair = document.createElement("div");
      availPair.className = "avail-pair";

      [
        { id: "lunch", label: "Lunch" },
        { id: "dinner", label: "Dinner" },
      ].forEach(function (svc) {
        const group = document.createElement("div");
        group.className = "avail-group";

        const groupLabel = document.createElement("span");
        groupLabel.className = "avail-group-label";
        groupLabel.textContent = svc.label;

        const availControl = document.createElement("div");
        availControl.className = "avail-control";
        availControl.setAttribute("role", "group");
        availControl.setAttribute(
          "aria-label",
          thali.name + " " + svc.label + " availability"
        );

        ["available", "sold_out"].forEach(function (val) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "avail-btn";
          btn.setAttribute("data-value", val);
          btn.setAttribute("data-service", svc.id);
          const isActive = thali.availability[svc.id] === val;
          btn.classList.toggle("is-active", isActive);
          btn.setAttribute("aria-pressed", String(isActive));
          btn.textContent = val === "available" ? "Available" : "Sold Out";
          btn.addEventListener("click", function () {
            thali.availability[svc.id] = val;
            Array.from(availControl.querySelectorAll(".avail-btn")).forEach(
              function (other) {
                const active = other.getAttribute("data-value") === val;
                other.classList.toggle("is-active", active);
                other.setAttribute("aria-pressed", String(active));
              }
            );
          });
          availControl.appendChild(btn);
        });

        group.append(groupLabel, availControl);
        availPair.appendChild(group);
      });

      head.append(titleWrap, availPair);
      card.appendChild(head);

      // Grid: photo column + fields
      const grid = document.createElement("div");
      grid.className = "owner-thali-grid";

      const photoCol = document.createElement("div");
      photoCol.className = "owner-photo-col";

      const frame = document.createElement("div");
      frame.className = "photo-frame photo-frame-thali";
      renderPhotoFrame(frame, thali);

      const photoActions = document.createElement("div");
      photoActions.className = "owner-photo-actions";

      const fileInputId = "photo-input-" + thali.id;
      const fileLabel = document.createElement("label");
      fileLabel.className = "file-label";
      fileLabel.setAttribute("for", fileInputId);
      fileLabel.textContent = thali.imageSrc ? "Replace Photo" : "Choose Photo";

      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.id = fileInputId;
      fileInput.className = "file-input-hidden";
      fileInput.accept = "image/*";

      const removePhotoBtn = document.createElement("button");
      removePhotoBtn.type = "button";
      removePhotoBtn.className = "btn-link-muted";
      removePhotoBtn.textContent = "Remove";
      removePhotoBtn.hidden = !thali.imageSrc;

      fileInput.addEventListener("change", function () {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        if (file.size > 400 * 1024) {
          renderErrors(menuErrorBox, [
            thali.name +
              ": please select an image under 400 KB for this browser-local prototype. Full image storage requires a backend.",
          ]);
          fileInput.value = "";
          return;
        }
        renderErrors(menuErrorBox, []);
        const reader = new FileReader();
        reader.onload = function () {
          thali.imageSrc = typeof reader.result === "string" ? reader.result : null;
          renderPhotoFrame(frame, thali);
          fileLabel.textContent = "Replace Photo";
          removePhotoBtn.hidden = false;
          refreshUnfinishedPill(thali);
        };
        reader.readAsDataURL(file);
      });

      removePhotoBtn.addEventListener("click", function () {
        thali.imageSrc = null;
        fileInput.value = "";
        renderPhotoFrame(frame, thali);
        fileLabel.textContent = "Choose Photo";
        removePhotoBtn.hidden = true;
        refreshUnfinishedPill(thali);
      });

      const photoHint = document.createElement("p");
      photoHint.className = "field-hint";
      photoHint.textContent =
        "Prototype only (max 400 KB in browser storage).";

      photoActions.append(fileLabel, fileInput, removePhotoBtn);
      photoCol.append(frame, photoActions, photoHint);

      // Right column: fields
      const fields = document.createElement("div");
      fields.className = "owner-fields";

      const row2 = document.createElement("div");
      row2.className = "field-row-2";

      // Name
      const nameField = document.createElement("label");
      nameField.className = "field";
      const nameLabel = document.createElement("span");
      nameLabel.className = "field-label";
      nameLabel.textContent = "Thali name";
      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.className = "input";
      nameInput.value = thali.name;
      nameInput.addEventListener("input", function () {
        thali.name = nameInput.value;
        headingText.textContent = nameInput.value.trim() || thali.id;
      });
      nameField.append(nameLabel, nameInput);

      // Single shared price
      const priceField = document.createElement("label");
      priceField.className = "field";
      const priceLabel = document.createElement("span");
      priceLabel.className = "field-label";
      priceLabel.textContent = "Price (₹) — Lunch & Dinner";
      const priceInput = document.createElement("input");
      priceInput.type = "number";
      priceInput.min = "0";
      priceInput.step = "1";
      priceInput.className = "input";
      priceInput.placeholder = "Unset";
      priceInput.value =
        thali.price !== null && thali.price !== undefined ? String(thali.price) : "";
      priceInput.addEventListener("input", function () {
        const raw = priceInput.value.trim();
        thali.price = raw === "" ? null : raw;
        refreshUnfinishedPill(thali);
      });
      const priceHint = document.createElement("span");
      priceHint.className = "field-hint";
      priceHint.textContent = "Same price applies to both services.";
      priceField.append(priceLabel, priceInput, priceHint);

      row2.append(nameField, priceField);
      fields.appendChild(row2);

      // Description
      const descField = document.createElement("label");
      descField.className = "field";
      const descLabel = document.createElement("span");
      descLabel.className = "field-label";
      descLabel.textContent = "Description (optional)";
      const descInput = document.createElement("textarea");
      descInput.className = "textarea";
      descInput.placeholder = "Short customer-facing description...";
      descInput.value = thali.description || "";
      descInput.addEventListener("input", function () {
        thali.description = descInput.value;
      });
      descField.append(descLabel, descInput);
      fields.appendChild(descField);

      // Contents editors
      const contentsWrap = document.createElement("div");
      contentsWrap.className = thali.hasSeparateServiceContents
        ? "contents-editors is-split"
        : "contents-editors";

      if (thali.hasSeparateServiceContents) {
        contentsWrap.append(
          buildContentsEditor(thali, "lunch", "Lunch Contents"),
          buildContentsEditor(thali, "dinner", "Dinner Contents")
        );
      } else {
        contentsWrap.appendChild(
          buildContentsEditor(
            thali,
            "shared",
            "Shared Contents (Lunch & Dinner)"
          )
        );
      }

      fields.appendChild(contentsWrap);
      grid.append(photoCol, fields);
      card.appendChild(grid);
      thaliListEl.appendChild(card);

      refreshUnfinishedPill(thali);
    });
  }

  function renderScheduleInputs() {
    ["lunch", "dinner"].forEach(function (serviceId) {
      const svc = draftState.schedule[serviceId];
      const enabledEl = document.getElementById(serviceId + "-enabled");
      const openEl = document.getElementById(serviceId + "-open");
      const closeEl = document.getElementById(serviceId + "-close");
      const manualEl = document.getElementById(serviceId + "-manual");

      if (enabledEl) enabledEl.checked = Boolean(svc.enabled);
      if (openEl) openEl.value = svc.openTime || "";
      if (closeEl) closeEl.value = svc.closeTime || "";
      if (manualEl) manualEl.value = svc.manualStatus || "auto";
    });
    updateScheduleLiveValidation();
  }

  function updateScheduleLiveValidation() {
    const check = Store.validateSchedule(draftState.schedule);
    renderErrors(scheduleErrorBox, check.errors);
    return check;
  }

  function bindStaticListeners() {
    if (listenersBound) return;
    listenersBound = true;

    ["lunch", "dinner"].forEach(function (serviceId) {
      const enabledEl = document.getElementById(serviceId + "-enabled");
      const openEl = document.getElementById(serviceId + "-open");
      const closeEl = document.getElementById(serviceId + "-close");
      const manualEl = document.getElementById(serviceId + "-manual");

      if (enabledEl) {
        enabledEl.addEventListener("change", function () {
          draftState.schedule[serviceId].enabled = enabledEl.checked;
          updateScheduleLiveValidation();
        });
      }
      if (openEl) {
        openEl.addEventListener("input", function () {
          draftState.schedule[serviceId].openTime = openEl.value;
          updateScheduleLiveValidation();
        });
      }
      if (closeEl) {
        closeEl.addEventListener("input", function () {
          draftState.schedule[serviceId].closeTime = closeEl.value;
          updateScheduleLiveValidation();
        });
      }
      if (manualEl) {
        manualEl.addEventListener("change", function () {
          draftState.schedule[serviceId].manualStatus = manualEl.value;
          updateScheduleLiveValidation();
        });
      }
    });

    const publishMenuBtn = document.getElementById("btn-publish-menu");
    const publishMenuBottomBtn = document.getElementById("btn-publish-menu-bottom");
    const publishScheduleBtn = document.getElementById("btn-publish-schedule");
    const resetBtn = document.getElementById("btn-reset-defaults");

    if (publishMenuBtn) publishMenuBtn.addEventListener("click", publishMenu);
    if (publishMenuBottomBtn)
      publishMenuBottomBtn.addEventListener("click", publishMenu);
    if (publishScheduleBtn)
      publishScheduleBtn.addEventListener("click", publishSchedule);

    if (resetBtn) {
      resetBtn.addEventListener("click", function () {
        const fresh = Store.resetState();
        draftState = Store.clone(fresh);
        publishedState = Store.clone(fresh);
        renderErrors(menuErrorBox, []);
        renderErrors(scheduleErrorBox, []);
        renderMenuEditors();
        renderScheduleInputs();
        updateStatusClock();
        showFeedback(
          "Reset to blank defaults in this browser. No prices, dishes, or shop timings are pre-filled."
        );
      });
    }
  }

  function publishMenu() {
    clearFeedback();
    const validation = Store.validateMenu(draftState.thalis);
    renderErrors(menuErrorBox, validation.errors);
    if (!validation.valid) return;

    const next = Store.clone(publishedState);
    next.thalis = Store.clone(draftState.thalis);

    const res = Store.saveState(next);
    if (!res.ok) {
      renderErrors(menuErrorBox, [res.error]);
      return;
    }

    publishedState = Store.clone(res.state);
    draftState.thalis = Store.clone(res.state.thalis);
    renderMenuEditors();
    updateStatusClock();
    showFeedback(
      "Menu changes published to this browser’s localStorage. Open the customer site in the same browser to see them."
    );
  }

  function publishSchedule() {
    clearFeedback();
    const validation = updateScheduleLiveValidation();
    if (!validation.valid) return;

    const next = Store.clone(publishedState);
    next.schedule = Store.clone(draftState.schedule);

    const res = Store.saveState(next);
    if (!res.ok) {
      renderErrors(scheduleErrorBox, [res.error]);
      return;
    }

    publishedState = Store.clone(res.state);
    draftState.schedule = Store.clone(res.state.schedule);
    updateStatusClock();
    showFeedback(
      "Lunch & Dinner schedule published to this browser’s localStorage (Asia/Kolkata)."
    );
  }

  function init() {
    draftState = Store.clone(Store.loadState());
    publishedState = Store.clone(draftState);
    bindStaticListeners();
    clearFeedback();
    renderErrors(menuErrorBox, []);
    renderErrors(scheduleErrorBox, []);
    renderMenuEditors();
    renderScheduleInputs();
    updateStatusClock();
    if (clockTimer) {
      window.clearInterval(clockTimer);
    }
    clockTimer = window.setInterval(updateStatusClock, 1000);
    initialized = true;
  }

  function destroy() {
    if (clockTimer) {
      window.clearInterval(clockTimer);
      clockTimer = null;
    }
    clearFeedback();
    renderErrors(menuErrorBox, []);
    renderErrors(scheduleErrorBox, []);
    if (thaliListEl) {
      thaliListEl.textContent = "";
    }
    initialized = false;
  }

  window.ChamparanOwnerDashboard = {
    init: init,
    destroy: destroy,
    isInitialized: function () {
      return initialized;
    },
  };
})();
