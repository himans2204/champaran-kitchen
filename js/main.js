(function () {
  "use strict";

  const Store = window.ChamparanStore;
  const Cart = window.ChamparanCart;

  // 1. Mobile navigation toggle
  const navToggle = document.querySelector(".nav-toggle");
  const siteNav = document.getElementById("site-nav");

  function setMenuOpen(isOpen) {
    if (!navToggle || !siteNav) return;
    navToggle.setAttribute("aria-expanded", String(isOpen));
    siteNav.classList.toggle("is-open", isOpen);
  }

  if (navToggle && siteNav) {
    navToggle.addEventListener("click", function () {
      const expanded = navToggle.getAttribute("aria-expanded") === "true";
      setMenuOpen(!expanded);
    });

    siteNav.addEventListener("click", function (event) {
      if (event.target.closest("a")) {
        setMenuOpen(false);
      }
    });

    document.addEventListener("keydown", function (event) {
      if (
        event.key === "Escape" &&
        navToggle.getAttribute("aria-expanded") === "true"
      ) {
        setMenuOpen(false);
        navToggle.focus();
      }
    });

    const desktopQuery = window.matchMedia("(min-width: 768px)");
    const handleResize = function (e) {
      if (e.matches) {
        setMenuOpen(false);
      }
    };
    if (desktopQuery.addEventListener) {
      desktopQuery.addEventListener("change", handleResize);
    }
  }

  // 2. Customer state (reads owner menu/schedule WITHOUT ever modifying it)
  const statusBox = document.getElementById("service-status");
  const statusLabel = document.getElementById("service-status-label");
  const statusDetail = document.getElementById("service-status-detail");
  const thaliGrid = document.getElementById("thali-grid");
  const orderFeedback = document.getElementById("menu-order-feedback");
  const headerCartCount = document.getElementById("header-cart-count");
  const menuCartBar = document.getElementById("menu-cart-bar");
  const menuCartBarInfo = document.getElementById("menu-cart-bar-info");
  const orderStepsEl = document.getElementById("order-steps");
  const orderFlowBody = document.getElementById("order-flow-body");
  const orderFlowSection = document.getElementById("order-flow");

  let cartState = Cart ? Cart.loadCart() : { service: null, items: [] };
  const cardQuantities = {}; // { [thaliId]: number }
  let currentStep = "cart"; // "cart" | "checkout" | "summary" | "confirmation"
  let checkoutDraft = {
    name: "",
    mobile: "",
    orderType: "delivery",
    address: "",
    instructions: "",
    paymentPreference: "cod",
  };
  let checkoutErrors = {};
  let confirmedOrder = null;

  function scrollToOrderFlow() {
    if (!orderFlowSection) return;
    orderFlowSection.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function formatMoney(amount) {
    return Store.formatPriceINR(amount) || "₹0";
  }

  function renderServiceStatus(status) {
    if (!statusBox || !statusLabel || !statusDetail) return;

    statusBox.classList.toggle("is-open", status.isOpen);

    if (status.isOpen) {
      statusLabel.textContent = status.activeLabel + " Ordering Open";
      statusDetail.textContent =
        "Accepting " +
        status.activeLabel.toLowerCase() +
        " orders from " +
        Store.formatTime12h(status.openTime) +
        " to " +
        Store.formatTime12h(status.closeTime) +
        " IST.";
      return;
    }

    statusLabel.textContent = "Ordering Currently Closed";

    if (status.reason === "schedule_conflict") {
      statusDetail.textContent =
        "Service timings are being updated. Ordering is temporarily unavailable.";
    } else if (status.reason === "not_configured") {
      statusDetail.textContent = "Service timings will be updated here soon.";
    } else if (status.nextWindow) {
      statusDetail.textContent =
        "Next service: " +
        status.nextWindow.label +
        " (" +
        Store.formatTime12h(status.nextWindow.openTime) +
        " – " +
        Store.formatTime12h(status.nextWindow.closeTime) +
        " IST).";
    } else if (status.reason === "manually_closed") {
      statusDetail.textContent =
        "Temporarily closed. Ordering is currently paused.";
    } else {
      statusDetail.textContent =
        "Orders are accepted only during active Lunch or Dinner hours (IST).";
    }
  }

  function showMenuFeedback(message, includeCartLink) {
    if (!orderFeedback) return;
    orderFeedback.textContent = "";
    const msgSpan = document.createElement("span");
    msgSpan.textContent = message;
    orderFeedback.appendChild(msgSpan);

    if (includeCartLink) {
      const link = document.createElement("a");
      link.href = "#order-flow";
      link.className = "inline-action-link";
      link.textContent = "View Cart";
      link.addEventListener("click", function () {
        if (currentStep !== "cart") {
          currentStep = "cart";
          renderAll();
        }
      });
      orderFeedback.appendChild(link);
    }

    orderFeedback.hidden = false;
  }

  function updateCartBadges(summary) {
    if (headerCartCount) {
      if (summary.itemCount > 0) {
        headerCartCount.textContent = String(summary.itemCount);
        headerCartCount.hidden = false;
      } else {
        headerCartCount.textContent = "0";
        headerCartCount.hidden = true;
      }
    }

    if (menuCartBar && menuCartBarInfo) {
      if (summary.itemCount > 0 && currentStep !== "confirmation") {
        const noun = summary.itemCount === 1 ? "item" : "items";
        menuCartBarInfo.textContent =
          summary.itemCount +
          " " +
          noun +
          " in cart · " +
          formatMoney(summary.total);
        menuCartBar.hidden = false;
      } else {
        menuCartBar.hidden = true;
      }
    }
  }

  function buildQtyStepper(labelPrefix, value, onChange, disabled) {
    const wrap = document.createElement("div");
    wrap.className = "qty-stepper";

    const decBtn = document.createElement("button");
    decBtn.type = "button";
    decBtn.className = "qty-btn";
    decBtn.textContent = "−";
    decBtn.setAttribute("aria-label", "Decrease quantity for " + labelPrefix);
    decBtn.disabled = disabled || value <= Cart.MIN_QTY;

    const valSpan = document.createElement("span");
    valSpan.className = "qty-value";
    valSpan.setAttribute("aria-live", "polite");
    valSpan.textContent = String(value);

    const incBtn = document.createElement("button");
    incBtn.type = "button";
    incBtn.className = "qty-btn";
    incBtn.textContent = "+";
    incBtn.setAttribute("aria-label", "Increase quantity for " + labelPrefix);
    incBtn.disabled = disabled || value >= Cart.MAX_QTY;

    decBtn.addEventListener("click", function () {
      if (value > Cart.MIN_QTY) onChange(value - 1);
    });
    incBtn.addEventListener("click", function () {
      if (value < Cart.MAX_QTY) onChange(value + 1);
    });

    wrap.append(decBtn, valSpan, incBtn);
    return wrap;
  }

  function buildThaliCard(thali, status) {
    const serviceAvailability = Store.getThaliAvailability(
      thali,
      status.activeService
    );
    const isSoldOut = serviceAvailability === "sold_out";
    const addCheck = Cart
      ? Cart.canAddThali(thali, status, Store)
      : { ok: false, reason: "Cart unavailable." };

    if (!cardQuantities[thali.id]) {
      cardQuantities[thali.id] = 1;
    }

    const card = document.createElement("article");
    card.className = "thali-card";
    if (isSoldOut) {
      card.classList.add("is-sold-out");
    }
    card.setAttribute("data-category", thali.category);

    // Media frame
    const frame = document.createElement("div");
    frame.className = "photo-frame photo-frame-thali";

    if (thali.imageSrc) {
      const img = document.createElement("img");
      img.src = thali.imageSrc;
      img.alt = "Representative photograph of " + thali.name;
      img.loading = "lazy";
      frame.appendChild(img);
    } else {
      frame.setAttribute("role", "img");
      frame.setAttribute(
        "aria-label",
        "Representative photo placeholder for " + thali.name
      );

      const placeholder = document.createElement("div");
      placeholder.className = "photo-placeholder photo-placeholder-compact";

      const label = document.createElement("p");
      label.className = "placeholder-label";
      label.textContent = "Representative photo";

      const titleSm = document.createElement("p");
      titleSm.className = "placeholder-title-sm";
      titleSm.textContent = thali.name;

      const meta = document.createElement("p");
      meta.className = "placeholder-meta";
      const code = document.createElement("code");
      code.textContent = thali.imagePlaceholderPath;
      meta.appendChild(code);

      placeholder.append(label, titleSm, meta);
      frame.appendChild(placeholder);
    }

    // Body
    const body = document.createElement("div");
    body.className = "thali-body";

    const header = document.createElement("div");
    header.className = "thali-header";

    const title = document.createElement("h3");
    title.className = "thali-title";

    const dot = document.createElement("span");
    dot.className = "cat-dot cat-dot-" + thali.category;
    dot.setAttribute("aria-hidden", "true");

    const nameSpan = document.createElement("span");
    nameSpan.textContent = thali.name;

    title.append(dot, nameSpan);

    const availability = document.createElement("span");
    if (!status.isOpen) {
      availability.className = "availability-pill";
      availability.textContent = "Closed";
    } else if (isSoldOut) {
      availability.className = "availability-pill is-unavailable";
      availability.textContent = "Sold Out";
    } else {
      availability.className = "availability-pill is-available";
      availability.textContent = "Available";
    }

    header.append(title, availability);
    body.appendChild(header);

    if (thali.description) {
      const desc = document.createElement("p");
      desc.className = "thali-desc";
      desc.textContent = thali.description;
      body.appendChild(desc);
    }

    const contentInfo = Store.getThaliDisplayContents(
      thali,
      status.activeService
    );

    if (contentInfo.mode === "lunch" || contentInfo.mode === "dinner") {
      const tag = document.createElement("p");
      tag.className = "thali-service-tag";
      tag.textContent =
        contentInfo.mode === "lunch" ? "Lunch contents" : "Dinner contents";
      body.appendChild(tag);
    }

    if (contentInfo.items.length > 0) {
      const list = document.createElement("ul");
      list.className = "thali-contents";
      contentInfo.items.forEach(function (itemText) {
        const li = document.createElement("li");
        li.textContent = itemText;
        list.appendChild(li);
      });
      body.appendChild(list);
    } else if (contentInfo.mode === "service_specific_closed") {
      const emptyNote = document.createElement("p");
      emptyNote.className = "thali-desc";
      emptyNote.textContent =
        "Contents change between Lunch and Dinner and are displayed when ordering is open.";
      body.appendChild(emptyNote);
    } else {
      const emptyNote = document.createElement("p");
      emptyNote.className = "thali-desc";
      emptyNote.textContent = "Menu items will be updated by the kitchen.";
      body.appendChild(emptyNote);
    }

    // Footer: single shared price + qty selector / Add to Cart
    const footer = document.createElement("div");
    footer.className = "thali-footer";

    const price = document.createElement("span");
    const formattedPrice = Store.formatPriceINR(thali.price);
    if (formattedPrice) {
      price.className = "thali-price";
      price.textContent = formattedPrice;
    } else {
      price.className = "thali-price is-unset";
      price.textContent = "Price to be updated";
    }

    footer.appendChild(price);

    if (!addCheck.ok) {
      const disabledBtn = document.createElement("button");
      disabledBtn.type = "button";
      disabledBtn.className = "btn-order";
      disabledBtn.disabled = true;
      if (!status.isOpen) {
        disabledBtn.textContent = "Ordering Closed";
      } else if (isSoldOut) {
        disabledBtn.textContent = "Sold Out";
      } else {
        disabledBtn.textContent = "Price Not Set";
      }
      footer.appendChild(disabledBtn);
    } else {
      const addRow = document.createElement("div");
      addRow.className = "thali-add-row";

      const stepper = buildQtyStepper(
        thali.name,
        cardQuantities[thali.id],
        function (nextQty) {
          cardQuantities[thali.id] = Cart.clampQuantity(nextQty);
          renderAll();
        },
        false
      );

      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "btn-order";
      addBtn.textContent = "Add to Cart";
      addBtn.addEventListener("click", function () {
        const latestState = Store.loadState();
        const latestStatus = Store.getServiceStatus(
          latestState.schedule,
          new Date()
        );
        const latestThali = latestState.thalis.find(function (t) {
          return t.id === thali.id;
        });
        const qtyToAdd = cardQuantities[thali.id] || 1;
        const result = Cart.addItem(
          cartState,
          latestThali,
          qtyToAdd,
          latestStatus,
          Store
        );
        if (!result.ok) {
          showMenuFeedback(result.error, false);
          renderAll();
          return;
        }
        cartState = result.cart;
        cardQuantities[thali.id] = 1;
        if (currentStep === "confirmation") {
          currentStep = "cart";
          confirmedOrder = null;
        }
        const resetNote = result.serviceReset
          ? " (Previous service items were cleared.)"
          : "";
        showMenuFeedback(
          "Added " + qtyToAdd + " × " + latestThali.name + " to your cart." + resetNote,
          true
        );
        renderAll();
      });

      addRow.append(stepper, addBtn);
      footer.appendChild(addRow);
    }

    body.appendChild(footer);
    card.append(frame, body);

    return card;
  }

  function updateStepIndicator() {
    if (!orderStepsEl) return;
    const order = ["cart", "checkout", "summary", "confirmation"];
    const activeIdx = order.indexOf(currentStep);
    Array.from(orderStepsEl.querySelectorAll(".order-step-item")).forEach(
      function (li) {
        const step = li.getAttribute("data-step");
        const idx = order.indexOf(step);
        li.classList.toggle("is-active", step === currentStep);
        li.classList.toggle("is-done", idx < activeIdx);
        if (step === currentStep) {
          li.setAttribute("aria-current", "step");
        } else {
          li.removeAttribute("aria-current");
        }
      }
    );
  }

  function buildTotalsPanel(summary, titleText) {
    const panel = document.createElement("aside");
    panel.className = "order-panel";

    const heading = document.createElement("h3");
    heading.className = "order-panel-title";
    heading.textContent = titleText;
    panel.appendChild(heading);

    const list = document.createElement("div");
    list.className = "totals-list";

    const subRow = document.createElement("div");
    subRow.className = "totals-row";
    const subL = document.createElement("span");
    subL.textContent = "Subtotal (" + summary.itemCount + (summary.itemCount === 1 ? " item)" : " items)");
    const subV = document.createElement("span");
    subV.textContent = formatMoney(summary.subtotal);
    subRow.append(subL, subV);

    const delRow = document.createElement("div");
    delRow.className = "totals-row";
    const delL = document.createElement("span");
    delL.textContent = "Delivery Charges";
    const delV = document.createElement("span");
    delV.className = "totals-free";
    delV.textContent = "Free (" + formatMoney(summary.deliveryCharge) + ")";
    delRow.append(delL, delV);

    const grandRow = document.createElement("div");
    grandRow.className = "totals-row is-grand";
    const grandL = document.createElement("span");
    grandL.textContent = "Final Total";
    const grandV = document.createElement("span");
    grandV.textContent = formatMoney(summary.total);
    grandRow.append(grandL, grandV);

    list.append(subRow, delRow, grandRow);
    panel.appendChild(list);

    return panel;
  }

  function renderCartView(summary, status) {
    if (summary.lines.length === 0) {
      const panel = document.createElement("div");
      panel.className = "order-panel cart-empty";

      const title = document.createElement("h3");
      title.className = "cart-empty-title";
      title.textContent = "Your cart is empty";

      const desc = document.createElement("p");
      desc.textContent = status.isOpen
        ? "Select quantities from the Daily Thali Menu above to start your " +
          status.activeLabel +
          " order."
        : "Ordering is currently closed. Once a service window is open, you can add available thalis here.";

      const backLink = document.createElement("a");
      backLink.href = "#menu";
      backLink.className = "btn btn-secondary";
      backLink.textContent = "Browse Menu";

      panel.append(title, desc, backLink);
      orderFlowBody.appendChild(panel);
      return;
    }

    const layout = document.createElement("div");
    layout.className = "order-layout";

    const itemsPanel = document.createElement("div");
    itemsPanel.className = "order-panel";

    const heading = document.createElement("h3");
    heading.className = "order-panel-title";
    heading.textContent =
      "Cart Items" +
      (summary.service
        ? " — " + (summary.service === "lunch" ? "Lunch" : "Dinner")
        : "");
    itemsPanel.appendChild(heading);

    const list = document.createElement("div");
    list.className = "cart-list";

    summary.lines.forEach(function (line) {
      const row = document.createElement("div");
      row.className = "cart-item";
      if (line.issue) row.classList.add("has-issue");

      const info = document.createElement("div");
      info.className = "cart-item-info";

      const name = document.createElement("span");
      name.className = "cart-item-name";
      const dot = document.createElement("span");
      dot.className = "cat-dot cat-dot-" + line.category;
      dot.setAttribute("aria-hidden", "true");
      const nameText = document.createElement("span");
      nameText.textContent = line.name;
      name.append(dot, nameText);

      const unit = document.createElement("span");
      unit.className = "cart-item-unit";
      unit.textContent = line.hasPrice
        ? formatMoney(line.unitPrice) + " each"
        : "Price not set";

      info.append(name, unit);

      if (line.issue) {
        const issueEl = document.createElement("span");
        issueEl.className = "cart-item-issue";
        issueEl.textContent = line.issue;
        info.appendChild(issueEl);
      }

      const controls = document.createElement("div");
      controls.className = "cart-item-controls";
      controls.appendChild(
        buildQtyStepper(
          line.name,
          line.quantity,
          function (nextQty) {
            cartState = Cart.updateItemQuantity(
              cartState,
              line.thaliId,
              nextQty
            );
            renderAll();
          },
          Boolean(line.issue) || !status.isOpen
        )
      );

      const totalCol = document.createElement("div");
      totalCol.className = "cart-item-total-col";

      const lineTotal = document.createElement("span");
      lineTotal.className = "cart-item-total";
      lineTotal.textContent = formatMoney(line.lineTotal);

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "btn-remove-cart";
      removeBtn.textContent = "Remove";
      removeBtn.setAttribute("aria-label", "Remove " + line.name + " from cart");
      removeBtn.addEventListener("click", function () {
        cartState = Cart.removeItem(cartState, line.thaliId);
        renderAll();
      });

      totalCol.append(lineTotal, removeBtn);
      row.append(info, controls, totalCol);
      list.appendChild(row);
    });

    itemsPanel.appendChild(list);

    const totalsPanel = buildTotalsPanel(summary, "Price Summary");

    if (summary.blockingIssues.length > 0) {
      const alertBox = document.createElement("div");
      alertBox.className = "order-alert";
      alertBox.setAttribute("role", "alert");
      const strong = document.createElement("strong");
      strong.textContent = "Cannot proceed to checkout:";
      const ul = document.createElement("ul");
      summary.blockingIssues.forEach(function (issue) {
        const li = document.createElement("li");
        li.textContent = issue;
        ul.appendChild(li);
      });
      alertBox.append(strong, ul);
      totalsPanel.appendChild(alertBox);
    }

    const actions = document.createElement("div");
    actions.className = "order-panel-actions";

    const checkoutBtn = document.createElement("button");
    checkoutBtn.type = "button";
    checkoutBtn.className = "btn btn-primary";
    checkoutBtn.textContent = "Proceed to Checkout";
    checkoutBtn.disabled = !summary.canCheckout;
    checkoutBtn.addEventListener("click", function () {
      if (!summary.canCheckout) return;
      checkoutErrors = {};
      currentStep = "checkout";
      renderAll();
      scrollToOrderFlow();
    });

    const addMore = document.createElement("a");
    addMore.href = "#menu";
    addMore.className = "btn btn-secondary";
    addMore.textContent = "Add More Items";

    actions.append(checkoutBtn, addMore);
    totalsPanel.appendChild(actions);

    layout.append(itemsPanel, totalsPanel);
    orderFlowBody.appendChild(layout);
  }

  function renderCheckoutView(summary, status) {
    if (!summary.canCheckout) {
      currentStep = "cart";
      renderCartView(summary, status);
      return;
    }

    const layout = document.createElement("div");
    layout.className = "order-layout";

    const formPanel = document.createElement("div");
    formPanel.className = "order-panel";

    const heading = document.createElement("h3");
    heading.className = "order-panel-title";
    heading.textContent = "Customer Details";
    formPanel.appendChild(heading);

    const form = document.createElement("form");
    form.className = "checkout-form";
    form.noValidate = true;

    function addFieldError(container, fieldId, msg) {
      if (!msg) return;
      const err = document.createElement("span");
      err.className = "form-error";
      err.id = fieldId + "-error";
      err.setAttribute("role", "alert");
      err.textContent = msg;
      container.appendChild(err);
    }

    // Name
    const nameField = document.createElement("div");
    nameField.className = "form-field";
    const nameLabel = document.createElement("label");
    nameLabel.className = "form-label";
    nameLabel.setAttribute("for", "co-name");
    nameLabel.innerHTML = 'Full Name <span class="form-req" aria-hidden="true">*</span>';
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.id = "co-name";
    nameInput.className = "form-input";
    nameInput.required = true;
    nameInput.autocomplete = "name";
    nameInput.placeholder = "Your full name";
    nameInput.value = checkoutDraft.name;
    if (checkoutErrors.name) {
      nameInput.setAttribute("aria-invalid", "true");
      nameInput.setAttribute("aria-describedby", "co-name-error");
    }
    nameInput.addEventListener("input", function () {
      checkoutDraft.name = nameInput.value;
    });
    nameField.append(nameLabel, nameInput);
    addFieldError(nameField, "co-name", checkoutErrors.name);
    form.appendChild(nameField);

    // Mobile
    const mobileField = document.createElement("div");
    mobileField.className = "form-field";
    const mobileLabel = document.createElement("label");
    mobileLabel.className = "form-label";
    mobileLabel.setAttribute("for", "co-mobile");
    mobileLabel.innerHTML =
      'Mobile Number <span class="form-req" aria-hidden="true">*</span>';
    const mobileInput = document.createElement("input");
    mobileInput.type = "tel";
    mobileInput.inputMode = "numeric";
    mobileInput.id = "co-mobile";
    mobileInput.className = "form-input";
    mobileInput.required = true;
    mobileInput.autocomplete = "tel";
    mobileInput.placeholder = "10-digit Indian mobile number (e.g. 9876543210)";
    mobileInput.value = checkoutDraft.mobile;
    const mobileHint = document.createElement("span");
    mobileHint.className = "form-hint";
    mobileHint.textContent = "Accepts 10 digits starting with 6–9 (optional +91).";
    if (checkoutErrors.mobile) {
      mobileInput.setAttribute("aria-invalid", "true");
      mobileInput.setAttribute("aria-describedby", "co-mobile-error");
    }
    mobileInput.addEventListener("input", function () {
      checkoutDraft.mobile = mobileInput.value;
    });
    mobileField.append(mobileLabel, mobileInput, mobileHint);
    addFieldError(mobileField, "co-mobile", checkoutErrors.mobile);
    form.appendChild(mobileField);

    // Order type: Delivery or Pickup
    const typeFieldset = document.createElement("fieldset");
    typeFieldset.className = "radio-fieldset";
    const typeLegend = document.createElement("legend");
    typeLegend.className = "form-label";
    typeLegend.innerHTML =
      'Order Type <span class="form-req" aria-hidden="true">*</span>';
    typeFieldset.appendChild(typeLegend);

    const typeGrid = document.createElement("div");
    typeGrid.className = "radio-grid";

    [
      {
        value: "delivery",
        title: "Delivery",
        sub: "Free delivery (₹0) — address required",
      },
      {
        value: "pickup",
        title: "Pickup",
        sub: "Collect from kitchen — no address required",
      },
    ].forEach(function (opt) {
      const label = document.createElement("label");
      label.className = "radio-card";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "orderType";
      radio.value = opt.value;
      radio.checked = checkoutDraft.orderType === opt.value;
      radio.addEventListener("change", function () {
        checkoutDraft.orderType = opt.value;
        if (opt.value === "pickup") {
          delete checkoutErrors.address;
        }
        renderAll();
      });
      const textWrap = document.createElement("span");
      const t = document.createElement("span");
      t.className = "radio-card-title";
      t.textContent = opt.title;
      const s = document.createElement("span");
      s.className = "radio-card-sub";
      s.textContent = opt.sub;
      textWrap.append(t, s);
      label.append(radio, textWrap);
      typeGrid.appendChild(label);
    });
    typeFieldset.appendChild(typeGrid);
    addFieldError(typeFieldset, "co-type", checkoutErrors.orderType);
    form.appendChild(typeFieldset);

    // Address (required only for Delivery)
    const addrField = document.createElement("div");
    addrField.className = "form-field";
    const addrLabel = document.createElement("label");
    addrLabel.className = "form-label";
    addrLabel.setAttribute("for", "co-address");
    if (checkoutDraft.orderType === "delivery") {
      addrLabel.innerHTML =
        'Full Delivery Address <span class="form-req" aria-hidden="true">*</span>';
    } else {
      addrLabel.innerHTML =
        'Delivery Address <span class="form-opt">(not required for Pickup)</span>';
    }
    const addrInput = document.createElement("textarea");
    addrInput.id = "co-address";
    addrInput.className = "form-textarea";
    addrInput.autocomplete = "street-address";
    addrInput.placeholder =
      checkoutDraft.orderType === "delivery"
        ? "Flat/House no., building, street, area, landmark"
        : "Optional — not needed for Pickup";
    addrInput.required = checkoutDraft.orderType === "delivery";
    addrInput.value = checkoutDraft.address;
    if (checkoutErrors.address) {
      addrInput.setAttribute("aria-invalid", "true");
      addrInput.setAttribute("aria-describedby", "co-address-error");
    }
    addrInput.addEventListener("input", function () {
      checkoutDraft.address = addrInput.value;
    });
    addrField.append(addrLabel, addrInput);
    addFieldError(addrField, "co-address", checkoutErrors.address);
    form.appendChild(addrField);

    // Special instructions (optional)
    const instField = document.createElement("div");
    instField.className = "form-field";
    const instLabel = document.createElement("label");
    instLabel.className = "form-label";
    instLabel.setAttribute("for", "co-instructions");
    instLabel.innerHTML =
      'Special Instructions <span class="form-opt">(optional)</span>';
    const instInput = document.createElement("textarea");
    instInput.id = "co-instructions";
    instInput.className = "form-textarea";
    instInput.placeholder = "Any spice preference, cutlery request, or note...";
    instInput.value = checkoutDraft.instructions;
    instInput.addEventListener("input", function () {
      checkoutDraft.instructions = instInput.value;
    });
    instField.append(instLabel, instInput);
    form.appendChild(instField);

    // Payment preference (UPI or Cash on Delivery — no real payment!)
    const payFieldset = document.createElement("fieldset");
    payFieldset.className = "radio-fieldset";
    const payLegend = document.createElement("legend");
    payLegend.className = "form-label";
    payLegend.innerHTML =
      'Payment Preference <span class="form-req" aria-hidden="true">*</span>';
    payFieldset.appendChild(payLegend);

    const payGrid = document.createElement("div");
    payGrid.className = "radio-grid";

    [
      {
        value: "upi",
        title: "UPI",
        sub: "Preference only — no payment processed here",
      },
      {
        value: "cod",
        title: "Cash on Delivery",
        sub: "Pay in cash on delivery or pickup",
      },
    ].forEach(function (opt) {
      const label = document.createElement("label");
      label.className = "radio-card";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "paymentPreference";
      radio.value = opt.value;
      radio.checked = checkoutDraft.paymentPreference === opt.value;
      radio.addEventListener("change", function () {
        checkoutDraft.paymentPreference = opt.value;
      });
      const textWrap = document.createElement("span");
      const t = document.createElement("span");
      t.className = "radio-card-title";
      t.textContent = opt.title;
      const s = document.createElement("span");
      s.className = "radio-card-sub";
      s.textContent = opt.sub;
      textWrap.append(t, s);
      label.append(radio, textWrap);
      payGrid.appendChild(label);
    });
    payFieldset.appendChild(payGrid);
    addFieldError(payFieldset, "co-payment", checkoutErrors.paymentPreference);
    form.appendChild(payFieldset);

    const actions = document.createElement("div");
    actions.className = "order-panel-actions is-row";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "btn btn-secondary";
    backBtn.textContent = "Back to Cart";
    backBtn.addEventListener("click", function () {
      checkoutErrors = {};
      currentStep = "cart";
      renderAll();
      scrollToOrderFlow();
    });

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "btn btn-primary";
    submitBtn.textContent = "Review Order Summary";

    actions.append(backBtn, submitBtn);
    form.appendChild(actions);

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      const validation = Cart.validateCheckoutForm(checkoutDraft);
      if (!validation.valid) {
        checkoutErrors = validation.errors;
        renderAll();
        const firstInvalid = orderFlowBody.querySelector(
          '[aria-invalid="true"]'
        );
        if (firstInvalid) firstInvalid.focus();
        return;
      }
      checkoutErrors = {};
      checkoutDraft = validation.cleaned;
      currentStep = "summary";
      renderAll();
      scrollToOrderFlow();
    });

    formPanel.appendChild(form);

    const totalsPanel = buildTotalsPanel(summary, "Price Summary");
    const miniNote = document.createElement("div");
    miniNote.className = "demo-notice";
    miniNote.textContent =
      "Prototype only: no online payment gateway is connected and no real UPI charge will happen.";
    totalsPanel.appendChild(miniNote);

    layout.append(formPanel, totalsPanel);
    orderFlowBody.appendChild(layout);
  }

  function buildSummaryTable(lines) {
    const table = document.createElement("table");
    table.className = "summary-table";
    const thead = document.createElement("thead");
    const hrow = document.createElement("tr");
    ["Thali", "Qty", "Price", "Total"].forEach(function (label, idx) {
      const th = document.createElement("th");
      th.textContent = label;
      if (idx > 0) th.className = "col-num";
      hrow.appendChild(th);
    });
    thead.appendChild(hrow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    lines.forEach(function (line) {
      const tr = document.createElement("tr");
      const tdName = document.createElement("td");
      tdName.textContent = line.name;
      const tdQty = document.createElement("td");
      tdQty.className = "col-num";
      tdQty.textContent = String(line.quantity);
      const tdUnit = document.createElement("td");
      tdUnit.className = "col-num";
      tdUnit.textContent = formatMoney(line.unitPrice);
      const tdTot = document.createElement("td");
      tdTot.className = "col-num";
      tdTot.textContent = formatMoney(line.lineTotal);
      tr.append(tdName, tdQty, tdUnit, tdTot);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
  }

  function buildCustomerDetailsList(details) {
    const dl = document.createElement("dl");
    dl.className = "summary-dl";

    function addItem(dtText, ddText, wide) {
      const wrap = document.createElement("div");
      wrap.className = "summary-dl-item" + (wide ? " is-wide" : "");
      const dt = document.createElement("dt");
      dt.textContent = dtText;
      const dd = document.createElement("dd");
      dd.textContent = ddText;
      wrap.append(dt, dd);
      dl.appendChild(wrap);
    }

    addItem("Customer Name", details.name, false);
    addItem("Mobile Number", details.mobile, false);
    addItem(
      "Order Type",
      details.orderType === "pickup" ? "Pickup" : "Delivery (Free)",
      false
    );
    addItem(
      "Payment Preference",
      details.paymentPreference === "upi"
        ? "UPI (preference only)"
        : "Cash on Delivery",
      false
    );

    if (details.orderType === "delivery") {
      addItem("Delivery Address", details.address, true);
    }
    if (details.instructions) {
      addItem("Special Instructions", details.instructions, true);
    }

    return dl;
  }

  function renderSummaryView(summary, status) {
    if (!summary.canCheckout) {
      currentStep = "cart";
      renderCartView(summary, status);
      return;
    }

    const layout = document.createElement("div");
    layout.className = "order-layout";

    const reviewPanel = document.createElement("div");
    reviewPanel.className = "order-panel";

    const heading = document.createElement("h3");
    heading.className = "order-panel-title";
    heading.textContent =
      "Order Summary — " + status.activeLabel + " Service";
    reviewPanel.appendChild(heading);

    reviewPanel.appendChild(buildSummaryTable(summary.lines));
    reviewPanel.appendChild(buildCustomerDetailsList(checkoutDraft));

    const actions = document.createElement("div");
    actions.className = "order-panel-actions is-row";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "btn btn-secondary";
    backBtn.textContent = "Go Back & Edit";
    backBtn.addEventListener("click", function () {
      currentStep = "checkout";
      renderAll();
      scrollToOrderFlow();
    });

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "btn btn-primary";
    confirmBtn.textContent = "Confirm Demo Order";
    confirmBtn.addEventListener("click", function () {
      // Re-validate live state before generating demo confirmation
      const liveState = Store.loadState();
      const liveStatus = Store.getServiceStatus(liveState.schedule, new Date());
      const liveSummary = Cart.computeCartSummary(
        cartState,
        liveState,
        liveStatus,
        Store
      );
      if (!liveSummary.canCheckout) {
        currentStep = "cart";
        renderAll();
        return;
      }

      confirmedOrder = {
        reference: Cart.generateDemoOrderRef(liveStatus.now),
        serviceLabel: liveStatus.activeLabel,
        placedAtIST: liveStatus.now.date + " " + liveStatus.now.displayTime + " IST",
        lines: liveSummary.lines.slice(),
        itemCount: liveSummary.itemCount,
        subtotal: liveSummary.subtotal,
        deliveryCharge: liveSummary.deliveryCharge,
        total: liveSummary.total,
        customer: Object.assign({}, checkoutDraft),
      };

      cartState = Cart.clearCart();
      currentStep = "confirmation";
      if (orderFeedback) {
        orderFeedback.hidden = true;
        orderFeedback.textContent = "";
      }
      renderAll();
      scrollToOrderFlow();
    });

    actions.append(backBtn, confirmBtn);
    reviewPanel.appendChild(actions);

    const totalsPanel = buildTotalsPanel(summary, "Final Amount");
    const notice = document.createElement("div");
    notice.className = "demo-notice";
    notice.textContent =
      "Frontend demonstration only. Confirming creates a demo reference number — the shop will NOT receive this order.";
    totalsPanel.appendChild(notice);

    layout.append(reviewPanel, totalsPanel);
    orderFlowBody.appendChild(layout);
  }

  function renderConfirmationView() {
    if (!confirmedOrder) {
      currentStep = "cart";
      renderAll();
      return;
    }

    const panel = document.createElement("div");
    panel.className = "order-panel";

    const banner = document.createElement("div");
    banner.className = "confirm-banner";
    banner.setAttribute("role", "status");

    const title = document.createElement("h3");
    title.className = "confirm-banner-title";
    title.textContent = "Demo Order Reference Created (Not Sent to Shop)";

    const ref = document.createElement("p");
    ref.className = "confirm-ref";
    ref.textContent = confirmedOrder.reference;

    const note = document.createElement("p");
    note.className = "confirm-banner-text";
    note.innerHTML =
      "<strong>Frontend demonstration only:</strong> Champaran Kitchen has <strong>NOT</strong> received this order, no payment has been processed, and this order is not saved in a central system or order tracker.";

    const meta = document.createElement("p");
    meta.className = "form-hint";
    meta.style.marginTop = "0.5rem";
    meta.textContent =
      "Service: " +
      confirmedOrder.serviceLabel +
      " · Created at " +
      confirmedOrder.placedAtIST;

    banner.append(title, ref, note, meta);
    panel.appendChild(banner);

    panel.appendChild(buildSummaryTable(confirmedOrder.lines));
    panel.appendChild(buildCustomerDetailsList(confirmedOrder.customer));

    const totalsWrap = document.createElement("div");
    totalsWrap.style.marginTop = "1.25rem";
    totalsWrap.appendChild(
      buildTotalsPanel(
        {
          itemCount: confirmedOrder.itemCount,
          subtotal: confirmedOrder.subtotal,
          deliveryCharge: confirmedOrder.deliveryCharge,
          total: confirmedOrder.total,
        },
        "Order Total"
      )
    );
    panel.appendChild(totalsWrap);

    const actions = document.createElement("div");
    actions.className = "order-panel-actions";
    const newBtn = document.createElement("button");
    newBtn.type = "button";
    newBtn.className = "btn btn-primary";
    newBtn.textContent = "Start New Order";
    newBtn.addEventListener("click", function () {
      confirmedOrder = null;
      checkoutDraft = {
        name: "",
        mobile: "",
        orderType: "delivery",
        address: "",
        instructions: "",
        paymentPreference: "cod",
      };
      checkoutErrors = {};
      currentStep = "cart";
      renderAll();
      const menuSection = document.getElementById("menu");
      if (menuSection) {
        menuSection.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
    actions.appendChild(newBtn);
    panel.appendChild(actions);

    orderFlowBody.appendChild(panel);
  }

  function renderAll() {
    if (!Store || !thaliGrid) return;
    const state = Store.loadState();
    const status = Store.getServiceStatus(state.schedule, new Date());

    renderServiceStatus(status);
    thaliGrid.textContent = "";

    state.thalis.forEach(function (thali) {
      thaliGrid.appendChild(buildThaliCard(thali, status));
    });

    if (Cart && orderFlowBody) {
      const summary = Cart.computeCartSummary(
        cartState,
        state,
        status,
        Store
      );
      updateCartBadges(summary);
      updateStepIndicator();
      orderFlowBody.textContent = "";

      if (currentStep === "confirmation") {
        renderConfirmationView();
      } else if (currentStep === "summary") {
        renderSummaryView(summary, status);
      } else if (currentStep === "checkout") {
        renderCheckoutView(summary, status);
      } else {
        renderCartView(summary, status);
      }
    }

    if (!status.isOpen && orderFeedback && currentStep !== "confirmation") {
      // Keep error feedback hidden only if it wasn't triggered by a failed add
      if (orderFeedback.querySelector("a")) {
        orderFeedback.hidden = true;
        orderFeedback.textContent = "";
      }
    }
  }

  renderAll();

  // Re-check active service window every 30 seconds so closing boundaries take effect automatically
  window.setInterval(renderAll, 30000);

  // Sync live across tabs in the same browser when owner publishes changes in owner.html
  window.addEventListener("storage", function (event) {
    if (Store && event.key === Store.STORAGE_KEY) {
      renderAll();
    }
    if (Cart && event.key === Cart.CART_STORAGE_KEY) {
      cartState = Cart.loadCart();
      renderAll();
    }
  });

  // 3. Gentle highlight on the Order Now note when arriving from Order Now links
  const orderTriggers = document.querySelectorAll("[data-order-trigger]");
  const orderNote = document.getElementById("order-note");
  let highlightTimer = null;

  if (orderNote && orderTriggers.length > 0) {
    orderTriggers.forEach(function (trigger) {
      trigger.addEventListener("click", function () {
        if (highlightTimer) {
          window.clearTimeout(highlightTimer);
        }
        orderNote.classList.remove("is-highlighted");
        void orderNote.offsetWidth;
        orderNote.classList.add("is-highlighted");
        highlightTimer = window.setTimeout(function () {
          orderNote.classList.remove("is-highlighted");
        }, 2400);
      });
    });
  }
})();
