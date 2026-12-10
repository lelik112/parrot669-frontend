(() => {
  "use strict";
  const M = window.ParrotMessaging, t = M.t, node = M.node;
  const $ = id => document.getElementById(id);
  const app = $("messages-app"), historyNode = $("msg-history"), form = $("msg-compose");
  const loginForm = $("msg-login-form"), registerForm = $("msg-register-form");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const isUuid = value => typeof value === "string" && uuid.test(value);
  const isMessagingId = value => typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value)
    && (value.length < 19 || value <= "9223372036854775807");
  const isParrotId = window.ParrotCore.isParrotId;
  const sameUuid = (a,b) => isUuid(a) && isUuid(b) && a.toLowerCase() === b.toLowerCase();
  // Validate the producer ACK and this pending attempt before deleting any draft.
  function sendAcknowledged(value, attempt, senderProfileId) {
    const firstSend = attempt.endpoint === "/conversations";
    if (!record(value) || firstSend && !isMessagingId(value.conversationId)) return false;
    const item = firstSend ? value.message : value, payload = attempt.payload;
    return record(item) && isMessagingId(item.id)
      && Number.isInteger(item.sequence) && item.sequence > 0 && item.sequence <= 2147483647
      && isParrotId(item.senderProfileId) && item.senderProfileId === senderProfileId
      && sameUuid(item.clientMessageId, payload.clientMessageId)
      && typeof item.body === "string" && item.body === payload.body
      && item.from === (payload.from ?? null) && item.to === (payload.to ?? null)
      && typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt));
  }
  let actor = null, accountVersion = 0, threadVersion = 0, inboxVersion = 0;
  const initialQuery = new URLSearchParams(window.location.search);
  const calendarNudgeProperty = initialQuery.get("verifyCalendar") === "1" ? initialQuery.get("property") : null;
  let calendarNudgeApplied = false;
  let selectedConversationId = null;
  let active = null, inbox = [], nextCursor = null, inboxBusy = false, pollBusy = false;
  let messages = new Map(), fetchedThrough = 0, readThrough = 0, readBusy = false;
  let sending = false, pending = null, authBusy = false, threadError = null;
  let authRequested = false, guestLoginAccount = null;
  const guestDraftKey = propertyId => `parrot669-guest-draft:property:${propertyId}`;
  const registrationDraftKey = "parrot669-registration-draft";
  const registrationTabKey = "parrot669-registration-intent";
  const profileReturnKey = "parrot669-profile-return";

  function setText(target, value) {
    const text = String(value ?? "");
    if (target.textContent !== text) target.textContent = text;
  }
  function setAttribute(target, name, value) {
    if (target.getAttribute(name) !== value) target.setAttribute(name, value);
  }
  // Keyed siblings stay attached unless their order or membership really changes.
  function reconcileNodes(parent, nodes) {
    const focused = parent.contains(document.activeElement) ? document.activeElement : null;
    const keep = new Set(nodes);
    for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
    nodes.forEach((child,index) => {
      if (parent.children[index] !== child) parent.insertBefore(child,parent.children[index] || null);
    });
    if (focused?.isConnected && document.activeElement !== focused) focused.focus({preventScroll:true});
  }
  function status(text = "", error = false, target = $("msg-status")) {
    setText(target,text); target.classList.toggle("error", error);
    setAttribute(target,"role", error ? "alert" : "status");
  }
  function failed(error, target = $("msg-status")) {
    if (error.status === 401) { M.setUser(null); target = $("msg-status"); }
    if (target === $("msg-thread-notice")) threadError = error;
    status(M.errorText(error), true, target);
  }
  function dateLabel(value) {
    return new Intl.DateTimeFormat(document.documentElement.lang, {day:"numeric", month:"short", year:"numeric", timeZone:"UTC"})
      .format(new Date(value + "T12:00:00Z"));
  }
  function validDates(from, to) {
    if (!from && !to) return true;
    const valid = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
    return valid(from) && valid(to) && to > from;
  }
  function factualId(value) {
    return isParrotId(value);
  }
  function participantFacts() {
    const ownId = actor?.parrotId, hostId = active?.hostProfileId, guestId = active?.guestProfileId;
    if (![ownId,hostId,guestId].every(factualId) || hostId === guestId) return null;
    const ownHost = ownId === hostId, ownGuest = ownId === guestId;
    return ownHost === ownGuest ? null : {ownId,hostId,guestId,otherId:ownHost ? guestId : hostId,ownRole:ownHost ? "host" : "guest"};
  }
  function pendingFitsActive(attempt) {
    if (!isUuid(attempt?.payload?.clientMessageId)) return false;
    return attempt.endpoint === "/conversations"
      ? isUuid(active?.propertyId) && attempt.payload.propertyId === active.propertyId
      : isMessagingId(active?.id) && attempt.endpoint === `/conversations/${active.id}/messages`;
  }
  function participantRole(profileId) {
    const facts = participantFacts();
    if (!facts || !profileId) return "unknown";
    if (profileId === facts.hostId) return "host";
    if (profileId === facts.guestId) return "guest";
    return "unknown";
  }
  function roleLabel(role, self = false) {
    if (self && role === "host") return t("messageYouHost");
    if (self && role === "guest") return t("messageYouGuest");
    if (self) return t("messageYou");
    return t(role === "host" ? "messageHost" : role === "guest" ? "messageGuest" : "messageRoleUnknown");
  }
  function actorName() {
    return actor?.displayName || actor?.username || t("messageYou");
  }
  function otherProfileId() {
    return participantFacts()?.otherId || null;
  }
  function participantName(profileId) {
    if (profileId && profileId === actor?.parrotId) return actorName();
    if (profileId && profileId === otherProfileId() && active?.otherDisplayName) return active.otherDisplayName;
    return t("messageParticipantUnknown");
  }
  function authorText(profileId) {
    const self = Boolean(profileId) && profileId === actor?.parrotId;
    return `${participantName(profileId)} · ${roleLabel(participantRole(profileId),self)}`;
  }
  function queryDates() {
    const query = new URLSearchParams(window.location.search);
    const from = query.get("from") || "", to = query.get("to") || "";
    return validDates(from,to) ? {from,to} : {from:"",to:""};
  }
  function draftKey(context = active) {
    if (!context) return null;
    return actor ? `parrot669-draft:${actor.accountId}:${context.id || `property:${context.propertyId}`}` :
      context.propertyId ? guestDraftKey(context.propertyId) : null;
  }
  function saveDraft() {
    const key = draftKey(); if (!key) return;
    const draft = {body:form.elements.body.value,from:form.elements.from.value,
      to:form.elements.to.value,...(actor ? {pending} : {}),savedAt:Date.now()};
    try {
      window.ParrotCore.storage.session.setItem(key, JSON.stringify(draft));
    } catch {}
    if (!actor) try {
      const handoff = JSON.parse(window.ParrotCore.storage.local.getItem(registrationDraftKey) || "null");
      if (handoff?.propertyId === active?.propertyId && handoff.nonce === window.ParrotCore.storage.session.getItem(registrationTabKey) &&
          handoff.savedAt > Date.now() - 86400000)
        window.ParrotCore.storage.local.setItem(registrationDraftKey,JSON.stringify({...handoff,draft,savedAt:Date.now()}));
    } catch {}
  }
  function removeDraft(key) { try { if (key) window.ParrotCore.storage.session.removeItem(key); } catch {} }
  function promoteGuestDraft(user) {
    const propertyId = new URLSearchParams(window.location.search).get("property");
    if (!uuid.test(propertyId || "")) return;
    try {
      const marker = JSON.parse(window.ParrotCore.storage.local.getItem(registrationDraftKey) || "null");
      const fromRegistration = marker?.propertyId === propertyId && marker.savedAt > Date.now() - 86400000 &&
        marker.username?.toLowerCase() === user.username?.toLowerCase();
      // Once registration claims the guest draft, a different account must not inherit it via login.
      if (marker?.propertyId === propertyId && marker.savedAt > Date.now() - 86400000 && !fromRegistration) return;
      if (guestLoginAccount !== user.accountId && !fromRegistration) return;
      const key = guestDraftKey(propertyId);
      const localDraft = JSON.parse(window.ParrotCore.storage.session.getItem(key) || "null");
      const draft = localDraft?.savedAt > Date.now() - 86400000 ? localDraft : fromRegistration ? marker.draft : null;
      if (typeof draft?.body === "string" && draft.savedAt > Date.now() - 86400000) {
        window.ParrotCore.storage.session.setItem(`parrot669-draft:${user.accountId}:property:${propertyId}`,
          JSON.stringify({body:draft.body,from:draft.from || "",to:draft.to || "",pending:null,savedAt:Date.now()}));
        window.ParrotCore.storage.session.removeItem(key);
      }
      window.ParrotCore.storage.local.removeItem(registrationDraftKey);
      window.ParrotCore.storage.session.removeItem(registrationTabKey);
    } catch {}
  }
  function restoreDraft(dates = {}) {
    let draft = null;
    try {
      draft = JSON.parse(window.ParrotCore.storage.session.getItem(draftKey()) || "null");
      if (draft?.savedAt < Date.now() - 86400000 || typeof draft?.body !== "string") draft = null;
    } catch {}
    form.reset();
    const prefill = !calendarNudgeApplied && calendarNudgeProperty === active?.propertyId && !draft;
    form.elements.body.value = draft?.body || (prefill ? t("verifyCalendarDraft") : "");
    form.elements.from.value = draft?.from || dates.from || "";
    form.elements.to.value = draft?.to || dates.to || "";
    pending = actor ? draft?.pending || null : null;
    if (pending && !pendingFitsActive(pending)) pending = null;
    if (prefill) { calendarNudgeApplied = true; saveDraft(); }
    $("msg-dates").open = Boolean(form.elements.from.value || form.elements.to.value);
    updateComposer();
  }
  function setUrl(id) {
    const url = new URL(window.location.href); url.search = "";
    if (id) url.searchParams.set("conversation", id);
    if (url.pathname + url.search !== window.location.pathname + window.location.search)
      window.history.pushState(null, "", url.pathname + url.search);
  }
  function updateComposer() {
    form.hidden = !active?.canReply;
    for (const input of form.querySelectorAll("textarea,input")) input.disabled = sending || Boolean(pending);
    $("msg-send").disabled = sending || !active?.canReply;
    $("msg-send").textContent = t(sending ? "sending" : pending ? "pendingRetry" : "send");
    $("msg-block").hidden = !active?.id;
    $("msg-block").textContent = t(active?.blockedByMe ? "unblock" : "block");
    const notice = active?.blockedByMe ? "blockedMe" : active?.blockedByOther ? "blockedOther" :
      active?.id && !active.propertyId ? "errorDeleted" : active?.self ? "noSelf" :
      active && !active.canReply ? "errorDisabled" : pending ? "pendingUnknown" : null;
    status(threadError ? M.errorText(threadError) : notice ? t(notice) : "", Boolean(pending || threadError), $("msg-thread-notice"));
  }
  function renderContext() {
    const hasConversation = Boolean(active?.id);
    $("msg-property").textContent = active?.propertyTitle || (hasConversation ? t("messagePropertyUnavailable") : t("newEnquiry"));
    const ownRole = participantRole(actor?.parrotId);
    const currentRole = $("msg-current-role");
    currentRole.hidden = !active || !actor;
    currentRole.textContent = currentRole.hidden ? "" : `${actorName()} · ${roleLabel(ownRole,true)}`;
    const other = $("msg-other");
    if (active) {
      const otherId = otherProfileId();
      other.replaceChildren(
        node("span","messages-other-name",participantName(otherId)),
        node("span","messages-context-separator"," · "),
        node("span","messages-other-role",roleLabel(participantRole(otherId)))
      );
    } else other.replaceChildren();
    const facts = participantFacts();
    $("msg-own-profile").hidden = !actor?.accountId || !active?.id || facts?.ownRole !== "host";
    const propertyLink = $("msg-open-property");
    const ownProperty = facts?.ownRole === "host" &&
      uuid.test(active?.propertyId || "") && isMessagingId(active?.id);
    propertyLink.hidden = !ownProperty;
    if (ownProperty) propertyLink.href = `/host.html?property=${active.propertyId}&conversation=${active.id}`;
    else propertyLink.removeAttribute("href");
    updateComposer();
    if (messages.size) renderMessages();
  }
  function renderInbox() {
    const list = $("msg-list");
    const existing = new Map([...list.children].map(button => [button.dataset.conversationId,button]));
    const rows = [];
    for (const item of inbox) {
      let button = existing.get(item.id);
      if (!button) {
        button = node("button", "messages-conversation"); button.type = "button";
        button.dataset.conversationId = item.id;
        button.append(node("strong"),node("span"),node("small"));
        button.addEventListener("click", () => void openConversation(item.id));
      }
      setAttribute(button,"aria-current", String(item.id === active?.id));
      const unread = Number(item.unreadCount) > 0;
      button.classList.toggle("unread",unread);
      setText(button.children[0],item.propertyTitle);
      setText(button.children[1],item.otherDisplayName);
      setText(button.children[2],item.lastMessagePreview);
      if (unread) {
        if (!button.querySelector(".messaging-badge"))
          button.append(node("span", "messages-unread-label"),node("span", "messaging-badge"));
        setText(button.querySelector(".messages-unread-label"),t("unreadShort"));
        setText(button.querySelector(".messaging-badge"),item.unreadCount > 99 ? "99+" : item.unreadCount);
        setAttribute(button,"aria-label",`${item.propertyTitle}, ${item.otherDisplayName}, ${t("unreadCount")(item.unreadCount)}. ${item.lastMessagePreview}`);
      } else {
        button.querySelector(".messages-unread-label")?.remove();
        button.querySelector(".messaging-badge")?.remove();
        button.removeAttribute("aria-label");
      }
      rows.push(button);
    }
    reconcileNodes(list,rows);
    $("msg-more").hidden = !nextCursor;
    if ($("msg-inbox-retry").hidden) status(inbox.length ? "" : t(inboxBusy ? "loading" : "emptyInbox"), false, $("msg-inbox-status"));
  }
  async function loadInbox(more = false) {
    if (!actor || inboxBusy) return;
    inboxBusy = true; const version = accountVersion, request = ++inboxVersion;
    $("msg-inbox-retry").hidden = true;
    if (!inbox.length) status(t("loading"),false,$("msg-inbox-status"));
    $("msg-more").disabled = true;
    try {
      const cursor = more && nextCursor ? `&cursor=${encodeURIComponent(nextCursor)}` : "";
      const page = await M.api(`/conversations?limit=20${cursor}`);
      if (version !== accountVersion || request !== inboxVersion) return;
      const merged = new Map(inbox.map(item => [item.id,item]));
      page.items.forEach(item => { if (isMessagingId(item?.id)) merged.set(item.id,item); });
      inbox = [...merged.values()].sort((a,b) => Date.parse(b.updatedAt)-Date.parse(a.updatedAt) || b.id.localeCompare(a.id));
      if (more || inbox.length <= 20) nextCursor = page.nextCursor;
      inboxBusy = false; renderInbox();
    } catch (error) { if (version === accountVersion) { failed(error,$("msg-inbox-status")); $("msg-inbox-retry").hidden = !actor; } }
    finally { if (version === accountVersion) { inboxBusy = false; $("msg-more").disabled = false; } }
  }
  function atBottom() { return historyNode.scrollHeight - historyNode.scrollTop - historyNode.clientHeight < 45; }
  function threadVisible() { return !document.hidden && document.hasFocus() && historyNode.getClientRects().length > 0; }
  function renderMessages({bottom = false, older = false} = {}) {
    const previousHeight = historyNode.scrollHeight, previousTop = historyNode.scrollTop;
    const wasBottom = atBottom();
    const existing = new Map([...historyNode.children].map(bubble => [bubble.dataset.messageId,bubble]));
    const bubbles = [];
    let previousSender, groupLabelId = "", hasPrevious = false;
    for (const item of [...messages.values()].sort((a,b) => a.sequence-b.sequence)) {
      let bubble = existing.get(item.id);
      if (!bubble) {
        bubble = node("article");
        bubble.dataset.messageId = item.id;
        bubble.append(node("p","message-body"),node("time"));
      }
      const className = `message-bubble${factualId(item.senderProfileId) && item.senderProfileId === actor?.parrotId ? " mine" : ""}`;
      if (bubble.className !== className) bubble.className = className;
      const senderChanged = !hasPrevious || item.senderProfileId !== previousSender;
      let author = bubble.querySelector(".message-author");
      if (senderChanged) {
        groupLabelId = `msg-author-${item.sequence}`;
        if (!author) { author = node("p","message-author"); bubble.prepend(author); }
        author.id = groupLabelId; setText(author,authorText(item.senderProfileId));
      } else author?.remove();
      setAttribute(bubble,"role","group");
      setAttribute(bubble,"aria-labelledby",groupLabelId);
      bubble.dataset.senderRole = participantRole(item.senderProfileId);
      previousSender = item.senderProfileId; hasPrevious = true;
      let stay = bubble.querySelector(".message-stay");
      if (item.from && item.to) {
        if (!stay) { stay = node("p","message-stay"); bubble.insertBefore(stay,bubble.querySelector(".message-body")); }
        setText(stay,`${t("savedDates")}: ${dateLabel(item.from)} → ${dateLabel(item.to)}`);
      } else stay?.remove();
      setText(bubble.querySelector(".message-body"),item.body);
      const time = bubble.querySelector("time");
      setText(time,new Intl.DateTimeFormat(document.documentElement.lang,
        {day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}).format(new Date(item.createdAt)));
      setAttribute(time,"datetime",item.createdAt);
      bubbles.push(bubble);
    }
    reconcileNodes(historyNode,bubbles);
    $("msg-earlier").hidden = !messages.size || Math.min(...messages.keys()) <= 1;
    if (older) historyNode.scrollTop = previousTop + historyNode.scrollHeight - previousHeight;
    else if (bottom || wasBottom) historyNode.scrollTop = historyNode.scrollHeight;
    else historyNode.scrollTop = previousTop;
    $("msg-jump").hidden = atBottom();
    requestAnimationFrame(() => void acknowledgeRead());
  }
  async function acknowledgeRead() {
    if (!active?.id || readBusy || !atBottom() || !threadVisible() || fetchedThrough <= readThrough) return;
    const version = threadVersion, id = active.id, sequence = fetchedThrough;
    readBusy = true;
    try {
      const value = await M.api(`/conversations/${id}/read`, {method:"PUT", body:JSON.stringify({throughSequence:sequence})});
      if (version !== threadVersion) return;
      readThrough = Math.max(readThrough,value.throughSequence);
      // Only a fresh server count can account for a simultaneous incoming message.
      void loadInbox(); void M.refreshUnread();
    } catch (error) { if (error.status === 401 && version === threadVersion) M.setUser(null); }
    finally { if (version === threadVersion) readBusy = false; }
  }
  async function fetchMessages(version, {initial = false, older = false} = {}) {
    const id = active.id;
    let after = older ? Math.max(0,Math.min(...messages.keys()) - 51) : initial ? Math.max(0,active.lastSequence-50) : fetchedThrough;
    const page = await M.api(`/conversations/${id}/messages?afterSequence=${after}&limit=${older ? 50 : 100}`);
    if (version !== threadVersion) return;
    if (!page.items.every(item => isMessagingId(item?.id))) throw new Error(t("errorMissing"));
    let changed = false;
    for (const item of page.items) { if (!messages.has(item.sequence)) changed = true; messages.set(item.sequence,item); }
    if (!older && page.items.length) fetchedThrough = Math.max(fetchedThrough,page.items.at(-1).sequence);
    // A previous send may have committed even when its response was lost.
    const ownSenderId = participantFacts()?.ownId;
    if (pending && ownSenderId && pendingFitsActive(pending) && page.items.some(item =>
      factualId(item.senderProfileId) && item.senderProfileId === ownSenderId &&
      item.clientMessageId === pending.payload.clientMessageId)) {
      pending = null; threadError = null; form.reset(); removeDraft(draftKey()); updateComposer();
    }
    if (initial || changed) renderMessages({bottom:initial, older});
    if (!older && page.nextAfterSequence) await fetchMessages(version);
  }
  function prepareThread() {
    saveDraft(); threadVersion++; messages = new Map(); fetchedThrough = 0; readThrough = 0; readBusy = false;
    sending = false; pending = null; active = null; threadError = null;
    form.reset(); form.hidden = true; $("msg-thread").hidden = false; $("msg-empty").hidden = true;
    $("msg-block").disabled = false; $("msg-earlier").disabled = false;
    $("msg-earlier").hidden = true; $("msg-jump").hidden = true;
    historyNode.replaceChildren(); app.classList.add("has-thread");
    renderContext();
    status(t("loading"), false, $("msg-thread-notice"));
    return threadVersion;
  }
  async function openConversation(id, dates = {}, known = null, updateHistory = true) {
    if (!isMessagingId(id)) return status(t("errorMissing"),true);
    selectedConversationId = id;
    const version = prepareThread();
    try {
      const detail = known || await M.api(`/conversations/${id}`);
      if (version !== threadVersion) return;
      if (detail?.id !== id) throw new Error(t("errorMissing"));
      active = detail; readThrough = detail.readThroughSequence;
      if(updateHistory) setUrl(id);
      restoreDraft(dates); renderContext(); renderInbox(); status();
      if (window.matchMedia?.("(max-width:700px)").matches) {
        $("msg-property").focus({preventScroll:true}); app.scrollIntoView?.({block:"start"});
      }
      await fetchMessages(version,{initial:true});
    } catch (error) { if (version === threadVersion) failed(error,$("msg-thread-notice")); }
  }
  async function openEnquiry(propertyId, dates, updateHistory = true) {
    const version = prepareThread();
    try {
      const [options, existing] = await Promise.all([M.api(`/contact-options/${propertyId}`), M.api(`/conversations/for-property/${propertyId}`)]);
      if (version !== threadVersion) return;
      if (existing) {
        if (!isMessagingId(existing.id)) throw new Error(t("errorMissing"));
        // Move a pending first send to its server-created conversation without changing its idempotency key.
        try {
          const oldKey = `parrot669-draft:${actor.accountId}:property:${propertyId}`;
          const draft = window.ParrotCore.storage.session.getItem(oldKey);
          if (draft) { window.ParrotCore.storage.session.setItem(`parrot669-draft:${actor.accountId}:${existing.id}`,draft); window.ParrotCore.storage.session.removeItem(oldKey); }
        } catch {}
        return await openConversation(existing.id,dates,existing,updateHistory);
      }
      const ownProfileId = actor?.parrotId;
      const knownPair = factualId(ownProfileId) && factualId(options.hostProfileId);
      const self = knownPair && options.hostProfileId === ownProfileId;
      active = {id:null,propertyId,propertyTitle:options.propertyTitle,otherDisplayName:options.hostDisplayName,
        self,canReply:knownPair && !self};
      restoreDraft(dates); renderContext(); status();
    } catch (error) { if (version === threadVersion) failed(error,$("msg-thread-notice")); }
  }
  async function openGuestEnquiry(propertyId, dates) {
    const version = prepareThread();
    try {
      const options = await M.api(`/contact-options/${propertyId}`);
      if (version !== threadVersion) return;
      active = {id:null,propertyId,propertyTitle:options.propertyTitle,otherDisplayName:options.hostDisplayName,canReply:true};
      restoreDraft(dates); renderContext(); status();
    } catch (error) { if (version === threadVersion) failed(error,$("msg-thread-notice")); }
  }
  async function poll() {
    if (!actor || pollBusy || document.hidden) return;
    pollBusy = true; const version = threadVersion, account = accountVersion;
    try {
      await loadInbox();
      if (version !== threadVersion || !active?.id) return;
      const detail = await M.api(`/conversations/${active.id}`);
      if (version !== threadVersion) return;
      active = detail; renderContext();
      await fetchMessages(version); await acknowledgeRead();
    } catch (error) { if (version === threadVersion) failed(error,$("msg-thread-notice")); }
    finally { if (account === accountVersion) pollBusy = false; }
  }
  function activateSession(user) {
    if(user && actor?.accountId === user.accountId && (actor.parrotId ?? null) === (user.parrotId ?? null)) {
      actor=user; $("msg-account-name").textContent=user.username || t("account");
      if(active) renderContext();
      return;
    }
    saveDraft();
    if(actor?.accountId && user?.accountId && actor.accountId !== user.accountId)
      window.ParrotCore.storage.clearPrivate(actor.accountId);
    if (actor?.accountId && actor.accountId !== user?.accountId) {
      try { window.ParrotCore.storage.session.removeItem(profileReturnKey); } catch {}
    }
    if (user && !actor) promoteGuestDraft(user);
    guestLoginAccount = null; authRequested = false;
    actor = user; accountVersion++; threadVersion++; inboxVersion++;
    inboxBusy = false; pollBusy = false; readBusy = false; sending = false;
    active = null; inbox = []; nextCursor = null; messages = new Map(); pending = null; threadError = null;
    historyNode.replaceChildren(); $("msg-list").replaceChildren(); form.reset();
    $("msg-property").textContent = ""; $("msg-other").textContent = "";
    $("msg-current-role").textContent = ""; $("msg-current-role").hidden = true; selectedConversationId = null;
    $("msg-own-profile").hidden = true;
    $("msg-open-property").hidden = true; $("msg-open-property").removeAttribute("href");
    const query = new URLSearchParams(window.location.search);
    const propertyId = query.get("property"), guestEnquiry = !user && uuid.test(propertyId || "");
    $("msg-auth").hidden = Boolean(user) || guestEnquiry;
    $("msg-auth-lead").textContent = t("authLead");
    $("msg-find-housing").hidden = Boolean(user) || guestEnquiry;
    app.hidden = !user && !guestEnquiry; app.classList.toggle("guest-enquiry",guestEnquiry);
    $("msg-inbox").hidden = guestEnquiry;
    historyNode.hidden = guestEnquiry; $("msg-back").hidden = guestEnquiry;
    $("msg-guest-hint").hidden = !guestEnquiry;
    $("msg-account").hidden = !user;
    $("msg-login-link").hidden = Boolean(user);
    $("msg-register-link").hidden = Boolean(user);
    $("msg-account-name").textContent = user ? (user.username || t("account")) : "";
    $("msg-thread").hidden = true; $("msg-empty").hidden = false; app.classList.remove("has-thread");
    if (!user) { if (guestEnquiry) void openGuestEnquiry(propertyId,queryDates()); return; }
    status(); $("msg-session-retry").hidden = true;
    void loadInbox();
    if (isMessagingId(query.get("conversation"))) void openConversation(query.get("conversation"));
    else if (uuid.test(query.get("property") || "")) void openEnquiry(query.get("property"),queryDates());
  }
  async function boot() {
    status(t("loading")); $("msg-session-retry").hidden = true;
    try { await M.refreshSession(); status(); }
    catch (error) { status(M.errorText(error),true); $("msg-session-retry").hidden = false; }
  }
  function switchAuth(mode) {
    if (authBusy) return;
    loginForm.hidden = mode !== "login"; registerForm.hidden = mode !== "register";
    document.querySelectorAll("[data-msg-auth]").forEach(button => button.setAttribute("aria-pressed",String(button.dataset.msgAuth === mode)));
  }
  function showAuth(mode) {
    $("msg-auth").hidden = false;
    switchAuth(mode);
    (mode === "register" ? registerForm : loginForm).querySelector("input").focus();
  }
  function busyAuth(busy) {
    authBusy = busy;
    $("msg-auth").querySelectorAll("input,button").forEach(el => el.disabled = busy);
  }
  for (const [authForm,path] of [[loginForm,"/login"],[registerForm,"/register"]]) {
    authForm.addEventListener("submit", async event => {
      event.preventDefault(); if (authBusy || !authForm.reportValidity()) return;
      const values = Object.fromEntries(new FormData(authForm));
      busyAuth(true); status(t("loading"));
      try {
        const result = await M.auth(path,{method:"POST",body:JSON.stringify(values),
          beforeSession:user => { if(path === "/login") guestLoginAccount=user.accountId; }});
        if (path === "/login") { guestLoginAccount = result.accountId; M.setUser(result); status(); }
        else {
          try { window.ParrotCore.storage.local.setItem("parrot669-message-return",JSON.stringify({path:window.location.pathname+window.location.search,expires:Date.now()+86400000})); } catch {}
          if (active?.propertyId) try {
            saveDraft();
            const nonce=crypto.randomUUID();
            window.ParrotCore.storage.session.setItem(registrationTabKey,nonce);
            window.ParrotCore.storage.local.setItem(registrationDraftKey,JSON.stringify({username:values.username,propertyId:active.propertyId,nonce,
              draft:{body:form.elements.body.value,from:form.elements.from.value,to:form.elements.to.value,savedAt:Date.now()},
              savedAt:Date.now()}));
          } catch {}
          status(t("registered")); loginForm.elements.login.value = values.email;
          busyAuth(false); switchAuth("login");
        }
      } catch (error) {
        status(error.status === 401 && error.code !== "EMAIL_VERIFICATION_REQUIRED" ? t("authError") : M.errorText(error),true);
      } finally { authForm.elements.password.value = ""; busyAuth(false); }
    });
  }
  $("msg-logout").addEventListener("click", async () => {
    const account = actor?.accountId; $("msg-logout").disabled = true;
    try { await M.auth("/logout",{method:"POST"}); M.setUser(null); M.clearDrafts(account); window.ParrotCore.storage.session.removeItem(profileReturnKey); status(); }
    catch (error) { failed(error); }
    finally { $("msg-logout").disabled = false; }
  });
  $("msg-login-link").addEventListener("click", event => {
    event.preventDefault();
    showAuth("login");
  });
  $("msg-register-link").addEventListener("click", event => {
    event.preventDefault();
    showAuth("register");
  });
  $("msg-own-profile").addEventListener("click", event => {
    if (!actor?.accountId || !active?.id || participantFacts()?.ownRole !== "host") {
      event.preventDefault(); return;
    }
    saveDraft();
    try { window.ParrotCore.storage.session.setItem(profileReturnKey,JSON.stringify({accountId:actor.accountId,conversationId:active.id,savedAt:Date.now()})); }
    catch { event.preventDefault(); status(t("errorNetwork"),true); }
  });
  document.querySelectorAll("[data-msg-auth]").forEach(button => button.addEventListener("click",() => switchAuth(button.dataset.msgAuth)));
  form.addEventListener("input", () => {
    threadError = null; updateComposer();
    for (const input of form.querySelectorAll("textarea,input")) input.setCustomValidity("");
    if (!sending && !pending) saveDraft();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault(); if (sending || !active?.canReply) return;
    const body = form.elements.body.value.trim(), from = form.elements.from.value, to = form.elements.to.value;
    form.elements.body.setCustomValidity(!body || [...body].length > 4000 ? t("characterLimit") : "");
    form.elements.to.setCustomValidity(validDates(from,to) ? "" : t("invalidDates"));
    if (!pending && !form.reportValidity()) return;
    if (!actor) {
      saveDraft(); authRequested = true;
      $("msg-auth-lead").textContent = t("authToSend");
      $("msg-find-housing").hidden = true;
      $("msg-auth").hidden = false;
      $("msg-auth").scrollIntoView?.({block:"center"});
      loginForm.elements.login.focus();
      return;
    }
    if (!pending) {
      const payload = {clientMessageId:crypto.randomUUID(),body,...(from && to ? {from,to} : {})};
      if (!active.id) payload.propertyId = active.propertyId;
      pending = {endpoint:active.id ? `/conversations/${active.id}/messages` : "/conversations",payload};
    }
    const attempt = pending, version = threadVersion, key = draftKey(), senderProfileId = actor.parrotId;
    saveDraft(); sending = true; threadError = null; updateComposer();
    try {
      const response = await M.api(attempt.endpoint,{method:"POST",body:JSON.stringify(attempt.payload),
        validate:value => sendAcknowledged(value, attempt, senderProfileId)});
      if (version !== threadVersion) return;
      removeDraft(key);
      pending = null; form.reset(); $("msg-dates").open = false; status();
      if (attempt.endpoint === "/conversations") await openConversation(response.conversationId);
      else {
        // Fetch from the last contiguous server cursor, not from the returned send sequence.
        await fetchMessages(version); await loadInbox();
      }
    } catch (error) {
      if (version !== threadVersion) return;
      // A damaged successful response may follow a committed write. Keep the
      // original endpoint/payload/key unless this attempt was definitively rejected.
      if (error.kind === "http" && error.status >= 400 && error.status < 500 && error.status !== 408 && error.code)
        pending = null;
      saveDraft(); failed(error,$("msg-thread-notice"));
      if (error.status === 409) void poll();
    } finally {
      if (version === threadVersion) { sending = false; updateComposer(); }
    }
  });
  $("msg-block").addEventListener("click", async () => {
    if (!active?.id || !actor) return;
    const version = threadVersion, id = active.id, blocked = !active.blockedByMe;
    if (blocked && !window.confirm(t("confirmBlock"))) return;
    $("msg-block").disabled = true;
    try {
      await M.api(`/conversations/${id}/block`,{method:"PUT",body:JSON.stringify({blocked})});
      if (version !== threadVersion) return;
      const detail = await M.api(`/conversations/${id}`);
      if (version !== threadVersion) return;
      active = detail; threadError = null;
      renderContext(); await loadInbox();
    } catch (error) { if (version === threadVersion) failed(error,$("msg-thread-notice")); }
    finally { if (version === threadVersion) $("msg-block").disabled = false; }
  });
  $("msg-earlier").addEventListener("click", async () => {
    if (!active?.id || !messages.size) return;
    const version = threadVersion; $("msg-earlier").disabled = true;
    try { await fetchMessages(version,{older:true}); }
    catch (error) { if (version === threadVersion) failed(error,$("msg-thread-notice")); }
    finally { if (version === threadVersion) $("msg-earlier").disabled = false; }
  });
  $("msg-back").addEventListener("click", () => {
    saveDraft(); threadVersion++; active = null; pending = null; sending = false; messages.clear();
    $("msg-thread").hidden = true; $("msg-empty").hidden = false; app.classList.remove("has-thread"); setUrl(null); renderInbox();
    [...$("msg-list").children].find(row => row.dataset.conversationId === selectedConversationId)?.focus({preventScroll:true});
    app.scrollIntoView?.({block:"start"});
  });
  $("msg-jump").addEventListener("click", () => { historyNode.scrollTop = historyNode.scrollHeight; void acknowledgeRead(); });
  historyNode.addEventListener("scroll", () => { $("msg-jump").hidden = atBottom(); void acknowledgeRead(); });
  $("msg-more").addEventListener("click", () => void loadInbox(true));
  $("msg-inbox-retry").addEventListener("click", () => void loadInbox());
  $("msg-session-retry").addEventListener("click", () => void boot());
  window.addEventListener("pagehide",saveDraft);
  window.addEventListener("popstate", () => {
    saveDraft();
    const query=new URLSearchParams(window.location.search),id=query.get("conversation"),property=query.get("property");
    if(actor && isMessagingId(id)) void openConversation(id,{},null,false);
    else if(uuid.test(property || "")) {
      if(actor) void openEnquiry(property,queryDates(),false);
      else void openGuestEnquiry(property,queryDates());
    }
    else {
      threadVersion++; active=null; pending=null; sending=false; messages.clear();
      $("msg-thread").hidden=true; $("msg-empty").hidden=false;
      app.classList.remove("has-thread"); renderInbox();
      [...$("msg-list").children].find(row => row.dataset.conversationId === selectedConversationId)?.focus({preventScroll:true});
    }
  });
  window.addEventListener("focus", () => void M.refreshSession().then(poll).catch(() => {}));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void poll(); });
  setInterval(() => void poll(),15000);
  function language(value) {
    document.documentElement.lang = value; document.title = `PARROT 669 — ${t("messages")}`;
    $("msg-search-link").textContent = {en:"Find availability",es:"Buscar disponibilidad",ca:"Cercar disponibilitat",ru:"Найти жильё"}[value];
    $("msg-host-link").textContent = {en:"For hosts",es:"Para propietarios",ca:"Per a propietaris",ru:"Владельцам"}[value];
    document.querySelectorAll("[data-msg-lang]").forEach(button => button.classList.toggle("active",button.dataset.msgLang === value));
    if (actor && !actor.username) $("msg-account-name").textContent = t("account");
    if (authRequested) $("msg-auth-lead").textContent = t("authToSend");
    if (actor) { renderInbox(); if (active) { renderContext(); renderMessages(); } }
    else if (active) renderContext();
  }
  M.onLanguage(language);
  document.querySelectorAll("[data-msg-lang]").forEach(button => button.addEventListener("click",() => {
    try { window.ParrotCore.storage.local.setItem("parrot669-language",button.dataset.msgLang); } catch {}
    M.setLanguage(button.dataset.msgLang);
  }));
  try { M.setLanguage(window.ParrotCore.storage.local.getItem("parrot669-language") || navigator.language.slice(0,2)); } catch { M.setLanguage("en"); }
  M.onSession(activateSession);
  // Markup keeps language controls inert while this module graph loads.
  // Bindings and the stored initial locale are now applied synchronously.
  document.querySelectorAll("[data-msg-lang]").forEach(button => { button.disabled = false; });
  document.body.dataset.messagesLanguageReady = "true";
  void boot();
})();
