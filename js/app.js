(function () {
  'use strict';

  // UI practice before the study: ?tutorial=1 (variant T1, drones 0). Loads config/tutorial.json (coach steps + vocab overlay).
  var tutorialMode = new URLSearchParams(location.search).get('tutorial') === '1';
  var tutorialCfg = null, coach = null;
  var PLACEHOLDER = 'Select...';
  var MODES = ['board', 'tiles', 'places', 'dropdown'];

  var vocab, config;
  var verbsById = {};
  var entities;          // {locations:[], surfaces:[], objects:[], devices:[]}
  var inputMode = 'tiles';
  var slots = [];        // {verb, params: {name: value}} — 카드를 추가한 만큼만 존재
  var maxSteps = Infinity;    // 추가할 수 있는 최대 카드 수. n이 없으면 제한 없음

  var metrics = null, t0 = 0, submitted = false, locked = false;
  var activeSlot = null;  // board 모드: 그림으로 채울 빈칸 {index, param}
  var insertAfter = null; // board 모드: "+"를 누른 카드 번호. 다음 카드는 그 뒤에 끼워진다 (null이면 맨 뒤)
  var popIndex = -1;     // board 모드: 방금 추가된 카드(팝업 애니메이션 대상)
  var picker = null;     // tiles 모드 선택창 상태: {verb, step, values, edit, index}
  var unity = null;      // Unity 모드일 때만 존재
  var unityMode = false; // 설정 오류로 unity가 만들어지지 않아도 부모의 checkpoint는 무시
  var trial = { trial_id: null, checkpoint_id: null };
  var pendingMessages = [];   // config 로딩 전에 도착한 메시지
  var checkpointSubmissions = {};
  var ready = false;
  var studyLog = null;
  // Batch collector (js/collector.js, collector/README.md): off unless config.collectorUrl is set
  var collector = null;
  var collected = { timeline: [], ready: null, cp1: null, cp2: null, cp3: null, run_complete: null, unity_error: null };
  var APP_VERSION = ((document.currentScript && /[?&]v=([^&]+)/.exec(document.currentScript.src)) || [])[1] || '';
  var allVerbs = [];     // vocab.verbs before the "enabled" filter: used to label the robot's done steps
  // Undo/Redo: JSON snapshots of `slots`. Reset at every checkpoint, so Undo never goes back past the carried-over plan.
  var history = { past: [], future: [], current: '[]' };
  var confirmOpen = false;

  function $(id) { return document.getElementById(id); }

  // ---------- 지표 / 트라이얼 ----------

  // 새 체크포인트 시작: 지표 초기화. keepPlan이면 이전 카드를 그대로 둔다.
  function startTrial(n, keepPlan) {
    insertAfter = null;
    if (!keepPlan) slots = [];
    trialSeq++;   // cards kept from before count as 'restored' at this checkpoint
    maxSteps = n == null ? Infinity : n;
    metrics = {
      opened_at: new Date().toISOString(),
      first_drag_ms: null,
      total_ms: null,
      move_count: 0,
      delete_count: 0,
      param_change_count: 0,
      click_count: 0,
      unity_pick_count: 0,
      unity_pick_rejected: 0,
      undo_count: 0,
      redo_count: 0,
      submit_cancel_count: 0,
      input_mode: inputMode,
      prefilled_cards: slots.length
    };
    metrics.cards_added = 0;
    metrics.restore_previous_count = 0;
    metrics.clear_all_count = 0;
    resetHistory();
    t0 = performance.now();
    submitted = false;
    if (studyLog) studyLog.begin(buildResponse());
  }

  function markFirstDrag() {
    if (metrics.first_drag_ms === null) metrics.first_drag_ms = Math.round(performance.now() - t0);
  }

  var plantPractice = new URLSearchParams(location.search).get('practice') === 'plant';
  // Unity build version: change it with every new Unity build (practice-player.html and unity/index.html use it for their file URLs).
  // Change index.html's js/app.js?v= to the same value: GitHub Pages lets browsers cache app.js for 10 minutes, and a stale app.js
  // asks for the Unity files with the OLD version, mixing cached and new build files (e.g. "Maximum call stack size exceeded").
  var BUILD_V = 'b1209g';

  // Practice room items: every clickable object in the Unity practice scene (ids = ClickableItem.itemId).
  // Only plant / brown_table / lamp are needed; the rest are there so hovering, clicking and searching work like the real task.
  var PRACTICE_ITEMS = {
    plant: 'Plant', brown_table: 'Brown table', lamp: 'Lamp', light_brown_table: 'Light brown table',
    black_table_1: 'Black table 1', black_table_2: 'Black table 2', black_table_3: 'Black table 3',
    small_table_1: 'Small table 1', small_table_2: 'Small table 2', heater: 'Heater', wardrobe: 'Wardrobe',
    plate: 'Plate', bottles: 'Bottles'
  };
  var PRACTICE_POOLS = {
    objects: ['plant', 'plate', 'bottles'],
    surfaces: ['brown_table', 'light_brown_table', 'black_table_1', 'black_table_2', 'black_table_3', 'small_table_1', 'small_table_2'],
    devices: ['lamp', 'heater'],
    locations: Object.keys(PRACTICE_ITEMS)
  };
  var PRACTICE_DONE_1 = [{verb:'Move to',args:['plant']},{verb:'Grab',args:['plant']},
                         {verb:'Move to',args:['brown_table']},{verb:'Place',args:['plant','brown_table']}];

  // ---- Practice messages: a popup with OK. On OK the popup shrinks into the status bar, which then keeps the same text.
  var practiceMsgQueue = [], practiceMsgOpen = false, practiceMsgNow = null, popupChain = 0;
  // opts: { ok: button label (default OK), then: called after the popup closes, title: heading,
  //         flow: true = show "Observe → Predict → Submit → Watch → Update", status: shorter text kept in the status bar }
  function practiceMessage(text, opts) {
    opts = opts || {};
    setStatus(opts.status || text);
    practiceMsgQueue.push({ text: text, ok: opts.ok, then: opts.then, title: opts.title, flow: !!opts.flow, shown: opts.shown,
      observing: !!opts.observing, demo: !!opts.demo, blocks: opts.blocks, skipTutorial: !!opts.skipTutorial });
    if (!practiceMsgOpen) showNextPracticeMessage();
  }
  function showNextPracticeMessage() {
    var msg = practiceMsgQueue.shift();
    if (msg === undefined) { practiceMsgOpen = false; practiceMsgNow = null; popupChain = 0; updateSceneInteractive(); return; }
    practiceMsgOpen = true; practiceMsgNow = msg;
    // at most two explanatory popups in a row (the flows are written that way; this only reports a regression)
    popupChain++;
    window.__popupMaxChain = Math.max(window.__popupMaxChain || 0, popupChain);
    if (popupChain > 2 && window.console) console.warn('more than two popups in a row:', msg.title || msg.text.slice(0, 40));
    var pop = $('practice-pop'), box = pop.querySelector('.practice-pop-box');
    var textEl = $('practice-pop-text');
    textEl.textContent = '';
    textEl.classList.toggle('rich', !!msg.blocks);
    if (msg.blocks) helpBlocks(textEl, msg.blocks); else textEl.textContent = msg.text;
    $('practice-pop-title').textContent = msg.title || '';
    $('practice-pop-title').hidden = !msg.title;
    $('practice-pop-flow').hidden = !msg.flow;
    $('practice-pop-demo').hidden = !msg.demo;
    $('practice-pop-ok').textContent = msg.ok || 'OK';
    $('practice-pop-skip').hidden = !msg.skipTutorial;
    document.body.classList.add('modal-open');
    applyPopupPolicy();
    updateSceneInteractive();
    if (msg.shown) msg.shown();
    box.style.transition = 'none'; box.style.transform = ''; box.style.opacity = '';
    pop.classList.remove('leaving');
    pop.hidden = false;
    $('practice-pop-ok').focus();
  }
  function closePracticeMessage() {
    var pop = $('practice-pop'), box = pop.querySelector('.practice-pop-box'), bar = $('status-bar');
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var closing = practiceMsgNow;
    var done = function () {
      pop.hidden = true;
      document.body.classList.remove('modal-open');
      bar.classList.remove('just-landed'); void bar.offsetWidth; bar.classList.add('just-landed');
      // a follow-up that opens a popup continues the chain; when nothing opens, showNextPracticeMessage ends it
      if (closing && closing.then) { practiceMsgOpen = false; practiceMsgNow = null; closing.then(); if (practiceMsgOpen) return; }
      showNextPracticeMessage();
    };
    if (reduce || bar.hidden) { done(); return; }
    // fly back to where the text lives (the status bar)
    var from = box.getBoundingClientRect(), to = bar.getBoundingClientRect();
    var dx = (to.left + to.width / 2) - (from.left + from.width / 2), dy = (to.top + to.height / 2) - (from.top + from.height / 2);
    var sx = to.width / from.width, sy = to.height / from.height;
    pop.classList.add('leaving');
    box.style.transition = 'transform 380ms cubic-bezier(.4,0,.2,1), opacity 380ms ease-in';
    box.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')';
    box.style.opacity = '0.2';
    var finished = false;
    var end = function () { if (finished) return; finished = true; box.removeEventListener('transitionend', end); done(); };
    box.addEventListener('transitionend', end);
    setTimeout(end, 500);
  }
  // The last prompt before the main study (practice finished or tutorial skipped): states the robot's goal, then start().
  function mainStudyTransition(intro, start) {
    practiceMessage(intro + ' ' + ROBOT_TASK + ' Are you ready to begin the experiment?', {
      blocks: [{ p: intro }, { kv: [ROBOT_GOAL_ROW, ['Your job', 'Predict what the robot will do.']] }, { p: 'Are you ready to begin the experiment?' }],
      title: 'Main study', ok: 'I am ready — start experiment', then: start });
  }
  // Tutorial (practice) start / end wall-clock times. The practice reloads into the main study, so they live in this
  // browser's storage (per pid) and are copied into every checkpoint's metrics (-> __js_cpN in Qualtrics).
  function tutorialTimesKey() { return 'hri-tutorial-times:' + (new URLSearchParams(location.search).get('pid') || 'no-pid'); }
  function readTutorialTimes() {
    try { return JSON.parse(window.localStorage.getItem(tutorialTimesKey())) || null; } catch (err) { return null; }
  }
  function markTutorial(field, extra) {
    var t = readTutorialTimes() || {};
    if (field === 'started_at' && t.started_at) return;   // a reload during the practice keeps the first start
    t[field] = new Date().toISOString();
    Object.assign(t, extra || {});
    if (t.started_at && t.ended_at) t.duration_ms = Date.parse(t.ended_at) - Date.parse(t.started_at);
    try { window.localStorage.setItem(tutorialTimesKey(), JSON.stringify(t)); } catch (err) {}
    if (studyLog) studyLog.record(field === 'started_at' ? 'tutorial_start' : 'tutorial_end', t);
  }
  function skipTutorialPractice(event) {
    event.preventDefault();
    markTutorial('ended_at', { skipped: true });
    if (studyLog) studyLog.record('tutorial_skipped', { tutorial_kind: assignedDrones() > 0 ? 'drones' : 'none' });
    var url = new URL(location.href);
    url.searchParams.delete('practice');
    url.searchParams.set('practice_done', '1');
    if (new URLSearchParams(location.search).has('pid')) {
      sendToParent({ type: 'practice_done', pid: new URLSearchParams(location.search).get('pid'),
        tutorial_kind: assignedDrones() > 0 ? 'drones' : 'none', assigned_drones: assignedDrones(), skipped: true });
    }
    // drop the rest of the tutorial (queued popups and the first popup's own follow-up) and show the transition prompt
    practiceMsgQueue = [];
    if (practiceMsgNow) practiceMsgNow.then = null;
    $('practice-pop').hidden = true;
    practiceMsgOpen = false; practiceMsgNow = null;
    mainStudyTransition('You skipped the tutorial.', function () { location.replace(url.href); });
  }

  // ---------- Robot replay (js/replay.js): records the scene while the robot moves, rewinds it on the bar below ----------
  var replay = null;
  function startReplay(frame, selector) {
    if (!window.SceneReplay) return;
    replay = window.SceneReplay.create($('unity-area'), $('replay-bar'), function (type, d) {
      if (studyLog) studyLog.record(type, d);
      updateSceneInteractive();   // replay opened / back to Live: Unity hover and click follow
    });
    replay.attach(frame, selector);
  }
  var robotMoving = false;   // true from Submit until the robot stops again (practice and experiment)
  function replayRecording(on) {
    robotMoving = !!on;
    if (on) hideSceneNext();
    applyPopupPolicy();   // the observation stage started or ended: re-apply blur to whatever popup is open
    if (replay) replay.recording(on);
    updateSceneInteractive();
  }

  // ---------- Scene interaction gate (tutorial and main study alike) ----------
  // Hover labels / outlines and clicks on things in the scene are off while the robot moves, while any modal is open and
  // while the replay shows the past; they come back by themselves when all of that is over (e.g. Live is pressed).
  function sceneInteractive() {
    var open = function (id) { var el = $(id); return !!el && !el.hidden; };
    return !robotMoving && !practiceMsgOpen && !confirmOpen && !open('help-pop') && !open('clear-pop') && !open('next-confirm') && (!replay || replay.isLive());
  }
  var sceneLocked = null;
  function updateSceneInteractive() {
    var area = $('unity-area');
    if (!area) return;
    var lock = !sceneInteractive();
    area.classList.toggle('scene-locked', lock);
    if (lock === sceneLocked) return;
    sceneLocked = lock;
    if (!lock) return;
    // drop whatever is hovered or focused right now, so no label stays on screen under the lock
    var f = document.activeElement;
    if (f && f.closest && f.closest('#plant-targets')) f.blur();
    try {
      var frame = area.querySelector('iframe'), canvas = frame && frame.contentDocument && frame.contentDocument.querySelector('#unity-canvas');
      if (canvas) canvas.dispatchEvent(new PointerEvent('pointerleave'));   // HostBridge then treats the pointer as outside Unity
    } catch (err) { /* cross-origin Unity: the CSS lock still applies */ }
  }

  // ---------- "Next" after the robot stops: the next explanation waits until the participant continues ----------
  var sceneNextGo = null;
  var sceneNextNoConfirm = false;
  function showSceneNext(label, status, go, noConfirm) {
    var area = $('unity-area'), btn = $('scene-next');
    if (!area) { go(); return; }
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'scene-next';
      btn.addEventListener('click', function () {
        if (!sceneNextNoConfirm) { openNextConfirm(); return; }
        var f = sceneNextGo; sceneNextGo = null;   // Start: nothing to rewatch yet, so no "are you sure?"
        hideSceneNext();
        if (studyLog) studyLog.record('scene_next', { label: btn.textContent });
        if (f) f();
        if (unity && unity.cp) collect('next_click');
      });
      $('next-confirm-back').addEventListener('click', function () { closeNextConfirm(true); });
      $('next-confirm-yes').addEventListener('click', function () {
        closeNextConfirm(false);
        var f = sceneNextGo; sceneNextGo = null;
        hideSceneNext();
        if (studyLog) studyLog.record('scene_next', { label: btn.textContent });
        if (f) f();
        if (unity && unity.cp) collect('next_click');
      });
      $('next-confirm').addEventListener('keydown', function (e) { if (e.key === 'Escape') closeNextConfirm(true); });
    }
    area.appendChild(btn);   // last child: above the replay view
    btn.textContent = label;
    btn.hidden = false;
    sceneNextGo = go;
    sceneNextNoConfirm = !!noConfirm;
    if (status) setStatus(status);
    btn.focus({ preventScroll: true });
  }
  // a quiet note inside the room (top centre): part of the scene, not a popup; clicks go through it
  function showSceneBanner(html) {
    var area = $('unity-area'), el = $('scene-banner');
    if (!area) return;
    if (!el) { el = document.createElement('div'); el.id = 'scene-banner'; el.setAttribute('role', 'status'); }
    area.appendChild(el);
    el.innerHTML = html;
    el.hidden = false;
  }
  function hideSceneBanner() { var b = $('scene-banner'); if (b) b.hidden = true; }
  function hideSceneNext() { var b = $('scene-next'); if (b) b.hidden = true; }
  // Next asks once more ("Are you sure?"), so nobody skips ahead by accident
  function openNextConfirm() {
    if (!sceneNextGo) return;
    $('next-confirm').hidden = false;
    $('panel').inert = true;
    applyPopupPolicy();
    if (studyLog) studyLog.record('scene_next_confirm_open', {});
    $('next-confirm-back').focus();
  }
  function closeNextConfirm(back) {
    if ($('next-confirm').hidden) return;
    $('next-confirm').hidden = true;
    $('panel').inert = false;
    updateSceneInteractive();
    if (back) {
      if (studyLog) studyLog.record('scene_next_confirm_cancel', {});
      var b = $('scene-next'); if (b && !b.hidden) b.focus({ preventScroll: true });
    }
  }
  setInterval(updateSceneInteractive, 400);   // safety net: whatever path opened or closed something, the gate catches up

  // ---------- Popup policy (one place for every popup) ----------
  // Placement: centred in the viewport, always. The only exception is a tour step of the practice that explains one UI
  //   element (startGuideTour): that callout stays anchored next to the element (updateGuide).
  // Blur: on, except while the participant is observing the robot move. "Observing" is the stage, not the frame:
  //   robotMoving runs from Submit (or the start of the run) until the next checkpoint / the end, so a short stop inside a
  //   run does not switch blur on. A message can also declare itself part of the observation stage (opts.observing).
  // The two rules are independent: being in the tutorial changes neither.
  function observingRobotMotion() {
    return robotMoving || (practiceMsgOpen && !!practiceMsgNow && practiceMsgNow.observing);
  }
  function popupBlur() { return !observingRobotMotion(); }
  function applyPopupPolicy() {
    var noBlur = !popupBlur();
    ['practice-pop', 'help-backdrop', 'clear-pop', 'confirm', 'next-confirm'].forEach(function (id) {
      var el = $(id);
      if (el) el.classList.toggle('no-blur', noBlur);
    });
    if (typeof updateGuide === 'function') updateGuide();   // tour dims follow the same rule
    updateSceneInteractive();
  }
  function replayMark(label, kind) { if (replay) replay.mark(label, kind); }

  // ---------- Checkpoint instructions: a modal at each stop that shrinks into the banner (status bar); click the banner to reopen ----------
  var CP_INSTRUCTIONS = {
    1: { title: 'Checkpoint 1 \u2014 Predict the robot\u2019s remaining plan',
         text: 'Please enter all the actions you think the robot will perform from this point until it finishes its task. Include your best guesses, even if you are unsure.\n\nEnter them in the order you think they will happen.',
         short: 'Checkpoint 1 \u2014 Enter all the actions you think the robot will perform until it finishes its task.' },
    2: { title: 'Checkpoint 2 \u2014 Update your prediction of the remaining plan',
         text: 'The robot has completed some actions since your previous prediction.\n\nYour prediction starts empty. Press Restore Previous Prediction to bring back what you submitted last time.\n\nUpdate your prediction so it contains all the actions you think the robot will perform from this point until it finishes its task. Remove actions that are already done, add new ones, and rearrange them. Include your best guesses, even if you are unsure.',
         short: 'Checkpoint 2 \u2014 Update your prediction: all remaining actions from now until the robot finishes.' },
    3: { title: 'Checkpoint 3 \u2014 Final update of the remaining plan',
         text: 'You have now observed more of the robot\u2019s behavior.\n\nYour prediction starts empty. Press Restore Previous Prediction to bring back what you submitted last time.\n\nUpdate your prediction so it contains all the actions you think the robot will perform from this point until it finishes its task. Include your best guesses, even if you are unsure.',
         short: 'Checkpoint 3 \u2014 Last update: all remaining actions from now until the robot finishes.' }
  };
  var DRONE_SCOPE = '\n\nYour predictions are not limited to the locations indicated by the drones.';
  function closeClearPop() {
    if ($('clear-pop').hidden) return;
    $('clear-pop').hidden = true;
    $('panel').inert = false;
    updateSceneInteractive();
  }
  // ---------- Help (?): instructions for the current phase and condition, one topic at a time (tabs, no long scroll).
  // Does not touch the prediction, the robot or the checkpoint. Logged in the study log only (help_open, help_topic).
  // Text marks: **bold**, *italic*. Blocks: { p: text } | { ul: [..] } | { ol: [..] } | { note: text }.
  var HELP_CP = {
    1: [{ ul: ['Enter **all the actions you think the robot will perform** from this point **until it finishes its task**.',
               'Enter them **in the order** you think they will happen.',
               'Include your best guesses, *even if you are unsure*.'] }],
    2: [{ p: 'The robot has completed some actions since your previous prediction.' },
        { ul: ['Your prediction starts **empty**. Press **Restore Previous Prediction** to bring back what you submitted last time.',
               'Update your prediction so it contains **all the actions you think the robot will perform from this point** until it finishes its task.',
               '**Remove** actions that are already done, **add** new ones, and **rearrange** them.',
               'Include your best guesses, *even if you are unsure*.'] }],
    3: [{ p: 'You have now observed more of the robot’s behavior.' },
        { ul: ['Your prediction starts **empty**. Press **Restore Previous Prediction** to bring back what you submitted last time.',
               '**Last update:** enter **all the actions you think the robot will perform from this point** until it finishes its task.',
               'Include your best guesses, *even if you are unsure*.'] }]
  };
  function helpSections() {
    var drones = assignedDrones() > 0, practice = plantPractice, place = practice ? 'room' : 'kitchen';
    var out = [];
    out.push({ id: 'task', tab: 'Your task', title: practice ? 'Your task (practice)' : 'Your task', blocks: practice ? [
      { p: '**Practice** predicting the robot’s upcoming actions.' },
      { ul: ['Use the **Action Builder** to enter your predictions and get familiar with the interface.',
             'You are **not controlling** the robot. It follows its own plan; your predictions do *not* change what it does.'] }
    ] : [
      { kv: [ROBOT_GOAL_ROW, ['Your job', '**Predict what the robot will do.**']] },
      { ul: ['*Observe* the kitchen and the robot’s behavior.',
             'Enter **all the remaining actions** you think the robot will perform, in order.',
             'You are **not controlling** the robot. It follows its own predetermined plan; your predictions do *not* change it.',
             'The robot **pauses at three checkpoints**. At each one, enter or revise your prediction.'] }
    ] });
    if (!practice && cpInstruction && HELP_CP[cpInstruction.index]) {
      var cpBlocks = HELP_CP[cpInstruction.index].slice();
      if (drones) cpBlocks.push({ note: 'Your predictions are **not limited** to the locations shown by the drones.' });
      out.push({ id: 'checkpoint', tab: 'Checkpoint ' + cpInstruction.index, title: cpInstruction.title, blocks: cpBlocks });
    }
    out.push({ id: 'builder', tab: 'Action Builder', title: 'Action Builder', blocks: [{ ol: [
      '**Add:** click an action (Move to, Grab, Place, Pour, Turn on) to add a card.',
      '**Fill the blank:** click the object in the ' + place + ', or type its name to search. You can also choose objects that *do not exist yet*.',
      '**Reorder:** drag a card or use the ↑ ↓ arrows. **Remove** a card with ×. **Undo / Redo** fix mistakes.',
      'Each checkpoint starts **empty**. **Restore Previous Prediction** puts back what you submitted at the last checkpoint. **Clear All** removes every card.',
      '**Submit** when your prediction is ready. Missing objects or a short prediction are allowed.'] }] });
    out.push({ id: 'robot', tab: 'Robot actions', title: 'Actual Robot Actions', blocks: [{ ul: [
      'The list of actions the robot has **really completed**.',
      'It is *not* based on your prediction.',
      '**Timeline** under the ' + place + ': press ▶ or drag it to replay what the robot already did. Blue dots = completed actions, red = checkpoints (hover a dot). **Live** returns to now. It does *not* control the robot.'] }] });
    if (drones) out.push({ id: 'drones', tab: 'Drones', title: 'Drones', blocks: [
      { p: 'Drones show **locations** the robot plans to visit.' },
      { ul: ['Each drone is **one future visit to a location**: *not* a specific action and *not* the order of actions.',
             'Drones heading to the same place merge into **one marker ×N**.',
             'They may show **only part** of the remaining plan. Do *not* limit your prediction to the drones: include **every** action you expect.'] }] });
    return out;
  }
  // **bold** / *italic* -> text nodes inside <strong> / <em> (no innerHTML)
  function helpInline(el, text) {
    text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/).forEach(function (part) {
      if (!part) return;
      var m = /^\*\*(.+)\*\*$/.exec(part) || null, n;
      if (m) { n = document.createElement('strong'); n.textContent = m[1]; }
      else if ((m = /^\*(.+)\*$/.exec(part))) { n = document.createElement('em'); n.textContent = m[1]; }
      else n = document.createTextNode(part);
      el.appendChild(n);
    });
    return el;
  }
  // Keep the reminder visible above the prediction cards. Drone markers show
  // locations, so they do not limit how many actions participants should predict.
  // Drones the reminder names: in the practice, the drones of the CURRENT practice stage (from the same visit list that
  // renderPracticeDrones draws: practice 1 = plant + brown table = 2, practice 2 = lamp = 1); in the main study, the real
  // assignment (URL drones, checked against Unity's drone_count in onUnityReady). 0-drone condition: no drones anywhere.
  function reminderDroneCount() {
    if (assignedDrones() === 0) return 0;
    if (!plantPractice) return assignedDrones();
    var stage = practiceStageVisits(practiceCP), seen = {};
    stage.forEach(function (id) { seen[id] = true; });
    return Object.keys(seen).length;   // one marker per distinct place (repeats merge into xN)
  }
  function allActionsText(short) {
    var n = reminderDroneCount();
    if (n > 0) {
      return short
        ? 'There may be **more steps than the ' + n + (n === 1 ? ' drone' : ' drones') + '** shown. Predict **ALL** of them.'
        : 'There may be **more steps than the ' + n + (n === 1 ? ' drone' : ' drones') + '** shown. Predict **ALL** the actions you think will happen, including actions beyond those indicated by the drones.';
    }
    return 'Predict **ALL** the actions you think the robot will perform.';
  }
  function refreshAllBanner() {
    var old = $('all-banner');
    if (old) old.replaceWith(allActionsCallout(true));
  }
  function allActionsCallout(short) {
    var el = document.createElement('p');
    el.className = 'all-callout all-banner';
    el.id = 'all-banner';
    var icon = document.createElement('span');
    icon.className = 'all-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = '!';
    el.appendChild(icon);
    el.appendChild(helpInline(document.createElement('span'), allActionsText(short)));
    el.lastChild.className = 'all-text';
    return el;
  }
  function helpBlocks(panel, blocks) {
    blocks.forEach(function (b) {
      if (b.h) { var hh = document.createElement('h4'); hh.className = 'msg-sub'; hh.textContent = b.h; panel.appendChild(hh); }
      if (b.p) panel.appendChild(helpInline(document.createElement('p'), b.p));
      if (b.note) { var n = helpInline(document.createElement('p'), b.note); n.className = 'help-note'; panel.appendChild(n); }
      if (b.kv) {   // labelled rows, e.g. Robot's goal / Your job
        var dl = document.createElement('dl'); dl.className = 'msg-kv';
        b.kv.forEach(function (row) {
          var dt = document.createElement('dt'); dt.textContent = row[0];
          dl.append(dt, helpInline(document.createElement('dd'), row[1]));
        });
        panel.appendChild(dl);
      }
      ['ul', 'ol'].forEach(function (tag) {
        if (!b[tag]) return;
        var list = document.createElement(tag);
        b[tag].forEach(function (t) { list.appendChild(helpInline(document.createElement('li'), t)); });
        panel.appendChild(list);
      });
    });
  }
  function showHelpTopic(id, log) {
    var secs = helpSections(), sec = secs.filter(function (x) { return x.id === id; })[0] || secs[0];
    document.querySelectorAll('#help-tabs [role="tab"]').forEach(function (t) {
      var on = t.dataset.topic === sec.id;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
    });
    var panel = $('help-panel');
    panel.textContent = '';
    panel.setAttribute('aria-labelledby', 'help-tab-' + sec.id);
    var h = document.createElement('h4'); h.textContent = sec.title; panel.appendChild(h);
    helpBlocks(panel, sec.blocks);
    if (log && studyLog) studyLog.record('help_topic', { topic: sec.id, checkpoint_id: metrics && metrics.checkpoint_id });
  }
  function openHelp() {
    var body = $('help-body'), secs = helpSections();
    body.textContent = '';
    var tabs = document.createElement('div');
    tabs.id = 'help-tabs'; tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Help topics');
    secs.forEach(function (sec) {
      var b = document.createElement('button');
      b.type = 'button'; b.id = 'help-tab-' + sec.id; b.dataset.topic = sec.id;
      b.setAttribute('role', 'tab'); b.setAttribute('aria-controls', 'help-panel');
      b.textContent = sec.tab;
      b.addEventListener('click', function () { showHelpTopic(sec.id, true); });
      tabs.appendChild(b);
    });
    tabs.addEventListener('keydown', function (e) {   // arrow keys move between topics
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      var list = Array.prototype.slice.call(tabs.children), i = list.indexOf(document.activeElement);
      if (i < 0) return;
      var next = list[(i + (e.key === 'ArrowRight' ? 1 : list.length - 1)) % list.length];
      next.focus(); next.click(); e.preventDefault();
    });
    var panel = document.createElement('div');
    panel.id = 'help-panel'; panel.setAttribute('role', 'tabpanel');
    body.append(tabs, panel);
    // open on the current checkpoint's instruction if there is one, else on the task
    showHelpTopic(secs.some(function (x) { return x.id === 'checkpoint'; }) ? 'checkpoint' : 'task', false);
    $('help-backdrop').hidden = false;
    $('help-pop').hidden = false;
    applyPopupPolicy();
    $('help-x').focus();
    if (studyLog) studyLog.record('help_open', { checkpoint_id: metrics && metrics.checkpoint_id, phase: plantPractice ? 'practice' : 'experiment' });
  }
  function closeHelp() {
    if ($('help-pop').hidden) return;
    $('help-pop').hidden = true;
    $('help-backdrop').hidden = true;
    updateSceneInteractive();
    if (studyLog) studyLog.record('help_close', { checkpoint_id: metrics && metrics.checkpoint_id });
    $('help-btn').focus();
  }
  var cpInstruction = null;   // the instruction of the open checkpoint (the banner reopens it)
  function showCheckpointInstruction(index, then) {
    var base = CP_INSTRUCTIONS[index];
    if (!base) { if (then) then(); return; }
    var ins = { index: index, title: base.title, short: base.short, text: base.text + (assignedDrones() > 0 ? DRONE_SCOPE : '') };
    ins.blocks = HELP_CP[index] ? HELP_CP[index].concat(assignedDrones() > 0 ? [{ note: 'Your predictions are **not limited** to the locations indicated by the drones.' }] : []) : null;
    cpInstruction = ins;
    var shownAt = performance.now();
    practiceMessage(ins.text, { blocks: ins.blocks, title: ins.title, ok: 'Got it', status: ins.short, then: function () {
      if (metrics) metrics.instruction_modal_ms = Math.round(performance.now() - shownAt);
      if (then) then();
    } });
  }
  function reopenInstruction() {
    if (!cpInstruction || practiceMsgOpen || !metrics || submitted) return;
    if (metrics) metrics.instruction_reopen_count = (metrics.instruction_reopen_count || 0) + 1;
    if (studyLog) studyLog.record('instruction_reopen', { checkpoint_id: metrics.checkpoint_id });
    practiceMessage(cpInstruction.text, { blocks: cpInstruction.blocks, title: cpInstruction.title, ok: 'Got it', status: cpInstruction.short });
  }
  // Role + task text shown before the main experiment (and at the start of the practice)
  // "Your Task": the tutorial never mentions coffee (the practice robot moves a plant / turns on a lamp). The main study states
  // only the robot's overall goal (ROBOT_TASK), shown before it starts on every path (practice done, tutorial skipped, no
  // practice) and in its task explanation / help; the actions themselves are still for the participant to predict.
  var ROBOT_TASK = 'Robot\u2019s goal: coffee making.';
  // the same goal as a labelled row, like the practice popups' "Robot's goal / Your job" box
  var ROBOT_GOAL_ROW = ['Robot\u2019s goal', '**Coffee making**: the robot makes coffee.'];
  var TUTORIAL_TASK = 'Your task is to practice predicting the robot\u2019s upcoming actions. Use the Action Builder to enter your predictions and familiarize yourself with the interface.\n\nYou are not controlling the robot. It follows its own plan, and your predictions do not change what it does.';
  var EXPERIMENT_TASK = ROBOT_TASK + '\n\nYour task is to predict what the robot will do. Observe the environment and the robot\u2019s behavior, and enter all the remaining actions you think the robot will perform.\n\nYou are not controlling the robot. It follows its own predetermined plan, and your predictions do not change its behavior. The robot pauses at three checkpoints. At each one, enter your prediction in the Action Builder in the order you think the actions will happen. You can revise it at later checkpoints.';
  var ROLE_TEXT = EXPERIMENT_TASK;
  var DRONE_TEXT = 'Drones show locations the robot plans to visit.\n\nEach drone represents one future location visit, not a specific action and not the order of actions. Drones heading to the same place merge into one marker labeled \u00d7N when they arrive.\n\nThe drones may show only part of the robot\u2019s remaining plan. Do not limit your prediction to the number of drones: include every action you think the robot will perform.';
  var NO_DRONE_TEXT = 'Observe the robot and the room, and make your best prediction using the information available. There are no additional indicators in your condition.';
  // Same content as the texts above, laid out for reading (bold key words, bullets, a note). The plain texts stay for the status bar.
  var TUTORIAL_TASK_BLOCKS = [
    { p: '**Your task:** practice predicting the robot\u2019s upcoming actions.' },
    { ul: ['Use the **Action Builder** to enter your predictions and get to know the interface.',
           'You are **not controlling the robot**. It follows its own plan; your predictions do *not* change what it does.'] }];
  var EXPERIMENT_TASK_BLOCKS = [
    { kv: [ROBOT_GOAL_ROW, ['Your job', 'Predict what the robot will do.']] },
    { ul: ['*Observe* the kitchen and the robot\u2019s behavior.',
           'Enter **all the remaining actions** you think the robot will perform, **in order**.',
           'You are **not controlling the robot**. It follows its own predetermined plan; your predictions do *not* change it.',
           'The robot **pauses at three checkpoints**. At each one, enter your prediction in the Action Builder. You can revise it at later checkpoints.'] }];
  var DRONE_BLOCKS = [
    { p: 'Drones show **locations** the robot plans to visit.' },
    { ul: ['Each drone represents **one future location visit**: *not* a specific action and *not* the order of actions.',
           'Drones heading to the same place merge into **one marker labeled \u00d7N** when they arrive.',
           'The drones may show **only part of the robot\u2019s remaining plan**.'] },
    { note: 'Do not limit your prediction to the number of drones: include **every** action you think the robot will perform.' }];
  var NO_DRONE_BLOCKS = [
    { ul: ['Observe the robot and the room, and make your **best prediction** using the information available.',
           'There are **no additional indicators** in your condition.'] }];
  function assignedDrones() { return Math.max(0, Number(new URLSearchParams(location.search).get('drones') || 0) || 0); }

  // ---------- Practice drones: same rule as the main study (one drone per upcoming Move-to visit, the next N visits;
  // repeated visits to one place share a marker with xN). Drawn by the panel over the practice room. 0 drones: none. ----------
  var PRACTICE_VISITS = ['plant', 'brown_table', 'lamp'];
  // visits of one practice stage: practice 1 = plant + brown table, practice 2 = lamp
  function practiceStageVisits(stage) { return stage === 1 ? PRACTICE_VISITS.slice(0, 2) : PRACTICE_VISITS.slice(2, 3); }
  var practiceVisitsDone = 0;
  function renderPracticeDrones() {
    var layer = $('practice-drones');
    if (!layer) return;
    // standardized across drone conditions 1-7: always the practice's 3 visits (0 drones: none)
    if (!assignedDrones()) { layer.hidden = true; layer.textContent = ''; return; }
    layer.hidden = false;
    // only the current practice's visits: practice 1 = plant + brown table (2 drones), practice 2 = lamp (1 drone)
    var upcoming = PRACTICE_VISITS.slice(practiceVisitsDone, practiceCP === 1 ? 2 : 3), counts = {}, order = [];
    upcoming.forEach(function (id) { if (!counts[id]) order.push(id); counts[id] = (counts[id] || 0) + 1; });
    Array.prototype.slice.call(layer.children).forEach(function (d) { if (order.indexOf(d.dataset.place) === -1) d.remove(); });
    order.forEach(function (id, k) {
      var item = document.querySelector('#plant-targets button[data-id="' + id + '"]');
      if (!item || item.style.visibility === 'hidden') return;
      var d = layer.querySelector('[data-place="' + id + '"]'), fresh = !d;
      if (fresh) {
        d = document.createElement('span');
        d.className = 'practice-drone flying';
        d.dataset.place = id;
        d.style.left = '50%'; d.style.top = '96%';   // take off from the bottom of the room, then fly to the destination
        layer.appendChild(d);
      }
      d.setAttribute('aria-label', 'Drone' + (counts[id] > 1 ? ' \u00d7' + counts[id] : ''));
      var go = function () {
        d.style.left = item.style.left;
        d.style.top = 'calc(' + item.style.top + ' - ' + (parseFloat(item.style.height) / 2 || 0) + '% - 4%)';
      };
      if (fresh) setTimeout(function () { go(); setTimeout(function () { d.classList.remove('flying'); }, 1100); }, 60 + 250 * k); else go();
    });
  }
  var practiceCP = 1;
  var practiceSkills = { move: false, delete: false };
  function practiceStepUses(step, ids) {
    return Object.keys(step.params).some(function (k) { return ids.indexOf(step.params[k]) !== -1; });
  }
  function finishPracticePlan() {
    if (practiceCP === 1 && (!practiceSkills.move || !practiceSkills.delete)) {
      practiceMessage(!practiceSkills.move
        ? 'Practice rearranging cards before submitting. Move a card using its arrows or drag handle, then put it back in the order you intend.'
        : 'Practice removing a card before submitting. Add an extra card and remove it with ×.');
      return;
    }
    // Both stages: the plan must be the right answer to go on. After more than two wrong submissions (the third one), it goes
    // on anyway and the right answer is shown, so nobody gets stuck in the tutorial.
    var right = practicePlanIs(PRACTICE_GOALS[practiceCP]);
    practiceFails[practiceCP] = practiceFails[practiceCP] || 0;
    if (!right) {
      practiceFails[practiceCP]++;
      if (studyLog) studyLog.record('practice_wrong_submit', { stage: practiceCP, attempt: practiceFails[practiceCP], cards: buildResponse() });
      if (practiceFails[practiceCP] <= PRACTICE_MAX_FAILS) {
        var left = PRACTICE_MAX_FAILS + 1 - practiceFails[practiceCP];
        practiceMessage((practiceCP === 1
          ? 'Not quite. Follow the yellow tips: Move to the plant, grab the plant, move to the brown table, place the plant on the brown table.'
          : 'Not quite. The robot will turn on the lamp. Think about what it has to do first, and check each step.') +
          ' Fix your prediction and submit again.', { title: 'Try again', status: 'Not quite — fix your prediction and submit again (' + left + (left === 1 ? ' try' : ' tries') + ' left).' });
        return;
      }
    }
    var after = right ? null : (practiceCP === 1
      ? 'The right answer was: Move to Plant → Grab Plant → Move to Brown table → Place Plant at Brown table. Now watch what the robot does.'
      : 'The right answer was: Move to Lamp → Turn on Lamp. Now watch what the robot does.');
    if (studyLog) studyLog.record('practice_submit', { stage: practiceCP, correct: right, wrong_attempts: practiceFails[practiceCP] });
    submitted = true;
    render(); setLocked(true);
    replayRecording(true);
    setStatus(practiceCP === 1 ? 'Prediction submitted. Now watch what the robot actually does.' : 'Prediction submitted. Watch what the robot does.');
    var run = function () { document.querySelector('.plant-room iframe').contentWindow.postMessage({type:'practice_run',cp:practiceCP},location.origin); };
    if (after) practiceMessage(after, { title: 'Moving on', then: run }); else run();
  }
  var PRACTICE_MAX_FAILS = 2, practiceFails = {};

  var practiceFreePlay = false;   // after practice 2: exploring the room, Submit is off
  var PRACTICE_DONE_2 = PRACTICE_DONE_1.concat([{verb:'Move to',args:['lamp']},{verb:'Turn on',args:['lamp']}]);
  function practiceArrived() {
    practiceVisitsDone = practiceCP === 1 ? 2 : 3;   // visits made: plant + brown table, then the lamp
    renderPracticeDrones();
    replayRecording(false);
    replayMark('Practice checkpoint ' + practiceCP, 'checkpoint');   // red dot, like the real study
    renderDone(practiceCP === 1 ? PRACTICE_DONE_1 : PRACTICE_DONE_2);
    // practice 1: Next (+ confirm) before the walkthrough; practice 2: straight to "Practice complete" (Next comes after exploring)
    if (practiceCP === 1) showSceneNext('Next \u2192', 'The robot stopped. Click Next to continue.', practiceContinue);
    else practiceContinue();
  }
  function practiceContinue() {
    if (practiceCP === 1) {
      practiceCP = 2;
      renderPracticeDrones();   // practice 2: one drone takes off for the lamp
      refreshAllBanner();       // the reminder now names practice 2's drone count
      activeSlot = null;
      trial.checkpoint_id = 'practice2';
      var previousPractice = JSON.parse(JSON.stringify(slots));
      startTrial(null, false);   // empty, as at the experiment's checkpoints; Restore brings practice 1 back
      metrics.previous_prediction = previousPractice;
      metrics.initial_cards = JSON.parse(JSON.stringify(slots));
      $('restore-previous').hidden = false;
      $('previous-submission').hidden = false;
      $('previous-cards').replaceChildren();
      previousPractice.forEach(function (card) {
        var li = document.createElement('li');
        li.textContent = card.verb + ' — ' + Object.values(card.params).map(labelFor).join(', ');
        $('previous-cards').appendChild(li);
      });
      setLocked(false);
      render();
      // short tour of the area that just filled up (its timeline help included), then practice 2 on their own (no pointer)
      startGuideTour([
        { el: $('done-area'), text: 'Actual Robot Actions \u2014 Already Completed: what the robot really did (not your prediction). It grows every time the robot stops.' },
        { el: $('replay-bar'), noBlur: true, avoid: 'unity-area', text: 'Timeline: press \u25b6 or drag the bar to replay those completed actions (it does not control the robot). Blue dots are completed actions, red dots are checkpoints; hover a dot to see what it is. Live comes back to now.' },
        { el: function () { var l = $('practice-drones'); return l && !l.hidden && l.firstChild ? $('unity-area') : null; }, text: 'The drones moved on: they now mark the location the robot plans to visit next.' }
      ], function () {
        setLocked(true);   // the plan stays locked until the Practice 2 popup is read
        showSceneNext('Next \u2192', 'Click Next when you are ready for Practice 2.', function () {
        practiceMessage('Practice 2: the robot will turn on the lamp. Enter the actions from now on (Restore Previous Prediction brings back your earlier one), then submit.', {
          blocks: [
            { kv: [['Robot\u2019s goal', 'Turn on the **lamp**.'], ['Your job', 'Update your prediction **on your own**.']] },
            { ul: ['Your prediction starts **empty**, as it will at each checkpoint in the experiment.',
                   'Press **Restore Previous Prediction** to bring back your earlier one, or start fresh.',
                   'Make it contain only the actions the robot will do **from now on**, then press **Submit**.',
                   '**No tips** this time. Press **?** at the top right if you need help.'] },
            { note: 'Any prediction is fine: the robot follows its *own* plan.' }
          ], title: 'Practice 2 \u2014 On your own', ok: 'Let\u2019s go', then: function () { setLocked(false); render(); } });
        });
      },
      'Guided practice done! Read the yellow tips and click Next.');
      return;
    }
    render(); setLocked(true);
    var goMain = function () {
      var url = new URL(location.href);
      url.searchParams.delete('practice');
      url.searchParams.set('practice_done','1');
      // (no comprehension questions: removed at the researcher's request, 2026-11-30)
      mainStudyTransition('The practice is over.', function () {
        markTutorial('ended_at', { skipped: false });
        if (inStudy) sendToParent({ type: 'practice_done', pid: new URLSearchParams(location.search).get('pid'),
          tutorial_kind: assignedDrones() > 0 ? 'drones' : 'none', assigned_drones: assignedDrones() });
        location.replace(url.href);
      });
    };
    var inStudy = new URLSearchParams(location.search).has('pid');
    // practice over: no popup over the room. A small card sits inside the scene (it never takes clicks) and the Next button
    // waits under it; meanwhile free exploration (hover, click, cards, replay; no Submit).
    practiceFreePlay = true;
    submitted = false;
    $('submit-btn').hidden = true;
    setLocked(false);
    render();
    if (studyLog) studyLog.record('practice_free_play', {});
    showSceneBanner('<b>\u2713 Practice complete \u2014 great job!</b><span>Explore freely: hover and click things, try the cards and the replay. Nothing here is recorded.</span>');
    showSceneNext('Next \u2192', 'Practice complete! Explore the room as you like. Click Next when you are ready for the main study.', function () {
      hideSceneBanner(); goMain();
    });
  }

  function addPracticeTarget(layer, id) {
    var button = document.createElement('button');
    button.type = 'button';
    button.dataset.id = id;
    button.style.visibility = 'hidden';
    var name = id === 'robot' ? 'Robot' : labelFor(id);
    button.setAttribute('aria-label', name);
    var label = document.createElement('span');
    label.textContent = name;
    button.appendChild(label);
    if (id === 'robot') {   // hover label only, as in the main study: clicking the robot fills nothing
      button.classList.add('hover-only');
      button.tabIndex = -1;
      button.setAttribute('aria-hidden', 'true');
    } else button.onclick = function () { onPracticeItemClicked(id); };
    layer.appendChild(button);
    return button;
  }

  // Same feedback as clicking in the real task: fill the blank, or say why it does not fit.
  function onPracticeItemClicked(id) {
    if (!editable()) return;
    var target = currentTarget();
    if (!target) { pickNote('Choose an action below first, then click ' + labelFor(id) + ' in the room.'); return; }
    if (fillSlot(target, id)) { markFirstDrag(); return; }
    pickNote(labelFor(id) + ' does not fit step ' + (target.index + 1) + ' (' + verbsById[slots[target.index].verb].label + ').');
  }


  // ---------- Practice guide: a game-style "click here" bubble that points at the next thing to click ----------
  // Worked out again from the plan each time (render + a 250 ms timer), so it follows whatever the participant does.
  // The correct plan, step by step (the robot walks first: Move to, then the action)
  var PRACTICE_GOALS = {
    1: [{verb:'move_to', args:['plant']}, {verb:'grab', args:['plant']},
        {verb:'move_to', args:['brown_table']}, {verb:'place', args:['plant','brown_table']}],
    2: [{verb:'move_to', args:['lamp']}, {verb:'turn_on', args:['lamp']}]
  };
  function practicePlanIs(goals) {
    return slots.length === goals.length && goals.every(function (g, i) {
      return slots[i].verb === g.verb && verbsById[g.verb].params.every(function (p, k) { return slots[i].params[p.name] === g.args[k]; });
    });
  }
  var guideOk = null, guideEl = null, guideOn = null, guideTour = [], guideTourAt = 0, guideTourDone = null, guideTourLock = true;
  function tourEl(t) { return typeof t.el === 'function' ? t.el() : t.el; }
  // A tour shows one explanation at a time with Back / Next. lock: the plan is locked meanwhile (default true).
  function startGuideTour(items, done, status, lock) {
    guideTour = items.filter(function (t) { var e = tourEl(t); return e && !e.hidden; });
    guideTourAt = 0; guideTourDone = done; guideTourLock = lock !== false;
    if (guideTour.length) {
      if (guideTourLock) setLocked(true);
      if (status) setStatus(status);
      tourEl(guideTour[0]).scrollIntoView({ block: 'nearest' });
    } else if (done) done();
    updateGuide();
  }
  function stepGuideTour(d) {
    guideTourAt = Math.max(0, guideTourAt + d);
    if (guideTourAt < guideTour.length) { var e = tourEl(guideTour[guideTourAt]); if (e) e.scrollIntoView({ block: 'nearest' }); updateGuide(); return; }
    guideTour = []; guideTourAt = 0;
    if (guideTourLock) { setLocked(false); render(); }
    var done = guideTourDone; guideTourDone = null;
    updateGuide();
    if (done) done();
  }
  var searchTipShown = false;
  function guideRow(i) { return document.querySelectorAll('#timeline .step-row')[i] || null; }
  function guideItem(id, text) {
    return { el: document.querySelector('#plant-targets button[data-id="' + id + '"]'), text: text || ('Click the ' + labelFor(id) + ' in the room, or type "' + labelFor(id) + '" in the blank'), scene: true };
  }
  function practiceGuideTarget() {
    if (!$('practice-pop').hidden || !$('help-pop').hidden) return null;   // a centred popup is open: no pointer over it
    if (guideTour.length && !guideTourLock && !tourEl(guideTour[guideTourAt])) stepGuideTour(1);   // its box is gone (they went on)
    if (guideTour.length) { var cur = guideTour[guideTourAt];
      return { el: tourEl(cur), text: cur.text, tour: true, noBlur: !!cur.noBlur, avoid: cur.avoid ? $(cur.avoid) : null }; }
    // the first time a step's blank turns into a search box, explain it (once)
    var sb = document.querySelector('#timeline .slot-inline-search');
    if (practiceCP === 1 && sb && !searchTipShown) {
      searchTipShown = true;
      startGuideTour([{ el: function () { return document.querySelector('#timeline .slot-inline-search'); },
        text: 'Tip: this blank is a search box. You can type a name here (for example \u201cPlant\u201d) and pick it from the list, instead of clicking it in the room.' }],
        null, null, false);
      return { el: sb, text: guideTour[0].text, tour: true };
    }
    var nextBtn = $('scene-next');
    if (practiceCP === 1 && nextBtn && !nextBtn.hidden) return { el: nextBtn, text: 'Click Next to continue' };
    if (practiceCP !== 1) return null;   // practice 2: the participant does it alone (a wrong plan gets a Try again popup)
    if (confirmOpen) return { el: $('confirm-yes'), text: 'Click to send your plan' };
    if (!editable()) return null;
    var goals = PRACTICE_GOALS[practiceCP] || [], i, t = currentTarget();
    var remove = function (idx, text) { var r = guideRow(idx); return { el: r && r.querySelector('.step-remove'), text: text }; };
    // The right cards, only in another order (e.g. right after the "change the order" exercise): no delete hint. One OK puts
    // them back in the robot's order, so nothing has to be built again.
    var sorted = practiceOrderFix(goals);
    if (sorted) {
      // pointed at the last card, so the bubble sits under the list and never covers the arrows (moving back by hand still works)
      return { el: guideRow(slots.length - 1), text: 'The order changed. Click OK to put the cards back in the robot\u2019s order.',
        ok: function () { slots = sorted; render(); if (studyLog) studyLog.record('practice_order_restored', { cards: buildResponse() }); } };
    }
    for (i = 0; i < goals.length; i++) {
      var g = goals[i];
      if (i >= slots.length) return { el: document.querySelector('#verb-bar .verb-chip[data-verb="' + g.verb + '"]'), text: 'Click ' + verbsById[g.verb].label };
      if (slots[i].verb !== g.verb) return remove(i, 'This step is not right here. Click \u00d7 to delete it');
      var ps = verbsById[g.verb].params;
      for (var p = 0; p < ps.length; p++) {
        var val = slots[i].params[ps[p].name], ctl = guideRow(i) && guideRow(i).querySelectorAll('.slot-control')[p];
        if (val && val !== g.args[p]) return { el: ctl, text: 'Not this one. Click to change it' };
        if (!val) {
          if (t && t.index === i && t.param === ps[p].name)
            return guideItem(g.args[p], g.verb === 'move_to' ? 'The robot walks there first: click the ' + labelFor(g.args[p]) + ' in the room, or type \u201c' + labelFor(g.args[p]) + '\u201d in the blank' : null);
          return { el: ctl, text: 'Click this blank' };
        }
      }
    }
    if (slots.length > goals.length) return remove(goals.length, 'Not needed. Click \u00d7 to delete it');
    if (!practiceSkills.move) return { el: guideRow(0).querySelector('.move-down'),
      text: 'Tip: change the order of cards with the \u2191 \u2193 arrows, or drag a card by its handle. Click OK to continue.',
      ok: function () { practiceSkills.move = true; if (studyLog) studyLog.record('practice_reorder_tip_ok', {}); } };
    if (!practiceSkills.delete) return { el: document.querySelector('#verb-bar .verb-chip[data-verb="grab"]'), text: 'Try removing an action: add an extra Grab card, then remove it with ×.' };
    return { el: $('submit-btn'), text: 'Click Submit' };
  }
  // Every card is a (complete) goal step, each used once, but not in the goal order -> the cards in goal order; else null.
  function practiceOrderFix(goals) {
    if (!slots.length) return null;
    var used = {}, idx = [];
    for (var k = 0; k < slots.length; k++) {
      var hit = -1;
      for (var j = 0; j < goals.length && hit < 0; j++) {
        if (used[j] || slots[k].verb !== goals[j].verb) continue;
        var params = verbsById[goals[j].verb].params, same = true;
        for (var p = 0; p < params.length; p++) if (slots[k].params[params[p].name] !== goals[j].args[p]) same = false;
        if (same) hit = j;
      }
      if (hit < 0) return null;
      used[hit] = true; idx.push(hit);
    }
    var inOrder = idx.every(function (v, n) { return n === 0 || v > idx[n - 1]; });
    if (inOrder) return null;
    return slots.map(function (card, n) { return { card: card, at: idx[n] }; })
      .sort(function (a, b) { return a.at - b.at; }).map(function (x) { return x.card; });
  }
  // Tour: dim + blur everything around the explained element (4 panels), so the target stays crisp and stray clicks are blocked
  var guideDims = null;
  function placeGuideDim(r) {
    if (!guideDims) {
      guideDims = [0, 1, 2, 3].map(function () {
        var d = document.createElement('div');
        d.className = 'guide-dim';
        d.hidden = true;
        d.setAttribute('aria-hidden', 'true');
        document.body.appendChild(d);
        return d;
      });
    }
    if (!r || !popupBlur()) { guideDims.forEach(function (d) { d.hidden = true; }); return; }
    guideDims.forEach(function (d) { d.classList.toggle('pass', !guideTourLock); });   // unlocked tour: blur, but clicks go through
    var pad = 6, W = window.innerWidth, H = window.innerHeight;
    var L = Math.max(0, r.left - pad), T = Math.max(0, r.top - pad), Rr = Math.min(W, r.right + pad), B = Math.min(H, r.bottom + pad);
    [[0, 0, W, T], [0, B, W, H - B], [0, T, L, B - T], [Rr, T, W - Rr, B - T]].forEach(function (b, i) {
      var d = guideDims[i];
      d.hidden = b[2] <= 0 || b[3] <= 0;
      d.style.left = b[0] + 'px'; d.style.top = b[1] + 'px'; d.style.width = b[2] + 'px'; d.style.height = b[3] + 'px';
    });
  }
  function updateGuide() {
    if (!plantPractice) return;
    if (!guideEl) {
      guideEl = document.createElement('div');
      guideEl.id = 'guide';
      guideEl.setAttribute('aria-live', 'polite');
      guideEl.innerHTML = '<span class="guide-text"></span><span class="guide-btns"><button type="button" class="guide-back">Back</button>' +
        '<button type="button" class="guide-next">Next</button></span>';
      guideEl.querySelector('.guide-next').addEventListener('click', function () {
        if (guideOk) { var f = guideOk; guideOk = null; f(); updateGuide(); return; }   // a hint with an OK button
        stepGuideTour(1);
      });
      guideEl.querySelector('.guide-back').addEventListener('click', function () { stepGuideTour(-1); });
      document.body.appendChild(guideEl);
    }
    var g = practiceGuideTarget();
    var r = g && g.el && g.el.getBoundingClientRect();
    var visible = r && r.width > 0 && r.height > 0 && (!g.scene || g.el.style.visibility !== 'hidden');
    placeGuideDim(visible && g.tour && !g.noBlur ? r : null);   // noBlur: e.g. the timeline step, the scene stays visible
    if (guideOn && guideOn !== (visible ? g.el : null)) guideOn.classList.remove('guide-target');
    if (!visible) { guideEl.hidden = true; guideOn = null; guideOk = null; return; }
    guideOn = g.el;
    g.el.classList.add('guide-target');
    var txt = guideEl.querySelector('.guide-text');
    if (txt.textContent !== g.text) txt.textContent = g.text;
    guideOk = g.ok || null;
    guideEl.querySelector('.guide-btns').hidden = !g.tour && !g.ok;
    guideEl.querySelector('.guide-back').hidden = guideTourAt === 0 || !!g.ok;
    guideEl.querySelector('.guide-next').textContent = g.ok ? 'OK' : 'Next';
    guideEl.classList.toggle('tour', !!g.tour || !!g.ok);   // clickable bubble
    guideEl.classList.toggle('ok-hint', !!g.ok);
    guideEl.hidden = false;
    var w = guideEl.offsetWidth, h = guideEl.offsetHeight, gap = 14;
    var fitsBelow = r.bottom + gap + h + 8 <= window.innerHeight, fitsAbove = r.top - gap - h >= 8;
    var inside = !fitsBelow && !fitsAbove && r.height > h + 40;   // e.g. the whole scene: sit inside it, near the bottom
    var below = fitsBelow || !fitsAbove;
    var cx = r.left + r.width / 2;
    var left = Math.max(8, Math.min(cx - w / 2, window.innerWidth - w - 8));
    var top = inside ? Math.min(r.bottom, window.innerHeight) - h - 24 : below ? r.bottom + gap : r.top - gap - h;
    var side = false;
    if (g.avoid) {   // must not cover this element (the Unity view): below the target, else beside the element on the right
      var av = g.avoid.getBoundingClientRect();
      var overlaps = function (L, T) { return L < av.right && L + w > av.left && T < av.bottom && T + h > av.top; };
      if (fitsBelow) { below = true; inside = false; top = r.bottom + gap; }
      if (overlaps(left, top)) {
        side = true; inside = false;
        left = Math.min(av.right + gap, window.innerWidth - w - 8);
        top = Math.max(8, Math.min(r.top + r.height / 2 - h / 2, window.innerHeight - h - 8));
      }
    }
    guideEl.style.left = left + 'px';
    guideEl.style.top = top + 'px';
    guideEl.classList.toggle('inside', inside);
    guideEl.classList.toggle('side', side);
    guideEl.style.setProperty('--arrow-x', Math.max(14, Math.min(cx - left, w - 14)) + 'px');
    guideEl.classList.toggle('above', !below);
  }

  function openPlantRoom() {
    var area = $('unity-area');
    area.textContent = '';
    area.classList.add('has-frame', 'plant-room');
    var frame = document.createElement('iframe');
    frame.title = 'Plant practice room';
    frame.src = 'practice-player.html?v=' + BUILD_V;
    window.addEventListener('message', function (event) {
      if (event.origin !== location.origin || event.source !== frame.contentWindow) return;
      var hit = event.data;
      if (hit && hit.type === 'practice_target') {
        if (hit.id !== 'robot' && !Object.prototype.hasOwnProperty.call(PRACTICE_ITEMS, hit.id)) return;   // e.g. walls: not an item
        var button = Array.from(layer.children).find(function (el) { return el.dataset.id === hit.id; }) || addPracticeTarget(layer, hit.id);
        // smaller things on top: a plate on a table, a lamp on a rug must win the hover/click over the furniture under them
        Object.assign(button.style, {left:hit.x+'%',top:hit.y+'%',width:hit.w+'%',height:hit.h+'%',visibility:'visible',
          zIndex:String(Math.max(1, 10000 - Math.round(hit.w * hit.h)))});
        if (PRACTICE_VISITS.indexOf(hit.id) !== -1) renderPracticeDrones();
        return;
      }
      if (hit && hit.type === 'practice_failed') { setStatus('The practice room could not load. Please refresh and try again.',true); return; }
      if (!submitted) return;
      if (hit && hit.type === 'practice_arrived' && hit.cp === practiceCP) practiceArrived();
    });
    // Keep Unity and its hit regions in a single camera coordinate system.
    var stage = document.createElement('div');
    stage.className = 'practice-stage';
    area.appendChild(stage);
    stage.appendChild(frame);
    startReplay(frame, '#room');
    var layer = document.createElement('div');
    layer.id = 'plant-targets';
    stage.appendChild(layer);
    var droneLayer = document.createElement('div');
    droneLayer.id = 'practice-drones';
    droneLayer.hidden = true;
    stage.appendChild(droneLayer);
    // the three task items exist before Unity reports positions, so tests and keyboard users can reach them
    ['plant','brown_table','lamp'].forEach(function (id) { addPracticeTarget(layer, id); });
    startCheckpoint({trial_id:'plant-practice', checkpoint_id:'practice', entities:{}});
    // which practice this participant gets follows only the assigned drone count: 0 -> no drones, 1..7 -> the drone practice
    if (studyLog) studyLog.record('tutorial_kind', { tutorial_kind: assignedDrones() > 0 ? 'drones' : 'none', assigned_drones: assignedDrones() });
    markTutorial('started_at', { tutorial_kind: assignedDrones() > 0 ? 'drones' : 'none' });
    renderDone([]);
    // task popup -> drones / condition popup (two in a row at most) -> tour of the areas -> practice 1 popup -> the pointer
    setLocked(true);
    var drones = assignedDrones();
    // "Skip tutorial" link on this first popup is turned OFF for now. To bring it back, put `skipTutorial: true` back into the
    // options below (the link in index.html, its CSS and skipTutorialPractice() are all still in place).
    practiceMessage(TUTORIAL_TASK, { blocks: TUTORIAL_TASK_BLOCKS, title: 'Your Task (practice)', flow: true, ok: 'Next' /* , skipTutorial: true */ });
    if (drones) practiceMessage(DRONE_TEXT, { title: 'Drones', ok: 'Next', demo: true, then: function () { startTour(); }, blocks: DRONE_BLOCKS.concat([
      { p: '*Example above:* 3 drones are the robot\u2019s next 3 visits. Two fly to the same table and become one marker \u00d72.' }]) });
    else practiceMessage(NO_DRONE_TEXT, { blocks: NO_DRONE_BLOCKS, title: 'Your condition', ok: 'Next', then: function () { startTour(); } });
    var startTour = function () {
      startGuideTour([
        { el: area, text: 'This is the room where the robot works. Hover over a thing to see its name. Click it to use it in your prediction.' },
        { el: function () { return assignedDrones() > 0 ? area : null; },   // drone conditions only (markers may still be flying in)
          text: 'The drones in the room fly to locations the robot plans to visit (one drone per visit). They do not show actions or their order, and the robot may do more than they show.' },
        { el: $('plan-box') || $('timeline-area'), text: 'Action Builder (Your Prediction): your guesses about the robot\u2019s future actions. Pick an action, then fill its blank: click the object in the room, or type its name to search. Your prediction does not control the robot.' },
        { el: function () { return $('help-btn'); }, text: 'Help: press ? at any time to see the instructions again. It does not change your prediction.' }
      ], function () {
        practiceMessage('Practice 1: predict how the robot moves the plant to the brown table. Follow the yellow tips, then submit and watch.', {
          blocks: [
            { kv: [['Robot\u2019s goal', 'Move the **plant** to the **brown table**.'], ['Your job', 'Predict the robot\u2019s actions, step by step.']] },
            { ol: ['Follow the **yellow tips** to add actions and choose their objects.',
                   'Learn how to **reorder** cards, and try **removing** a card.',
                   'Press **Submit**, then **watch** what the robot does.'] }
          ], title: 'Practice 1 \u2014 Guided', ok: 'Start' });
      }, 'Read the yellow tips and click Next.');
    };
    setInterval(updateGuide, 250);   // follows Unity positions, scrolling, popups and the confirm box
  }

  function editable() { return !!metrics && !locked && !submitted; }

  // ---------- Undo / Redo ----------

  function resetHistory() {
    history = { past: [], future: [], current: JSON.stringify(slots) };
  }

  // Called from render() (every edit ends there) and from the dropdown select handler (the one edit without render).
  function recordHistory() {
    if (editable()) stampCards();
    var now = JSON.stringify(slots);
    if (now === history.current) return;
    history.past.push(history.current);
    history.future = [];
    history.current = now;
  }

  function applyHistory(from, to, counter) {
    if (!editable() || !from.length) return;
    to.push(history.current);
    history.current = from.pop();
    slots = JSON.parse(history.current);
    activeSlot = null;
    insertAfter = null;
    closePicker();
    metrics[counter]++;
    render();
    tutorialEvent(counter === 'undo_count' ? 'undo' : 'redo');
  }

  function undo() { applyHistory(history.past, history.future, 'undo_count'); }
  function redo() { applyHistory(history.future, history.past, 'redo_count'); }

  function updateHistoryButtons() {
    var u = $('undo-btn'), r = $('redo-btn');
    if (u) u.disabled = !editable() || !history.past.length;
    if (r) r.disabled = !editable() || !history.future.length;
  }

  // ---------- 어휘 / 선택지 ----------

  function labelFor(id) {
    if (vocab.labels && vocab.labels[id]) return vocab.labels[id];
    return String(id).replace(/_st$/, '').replace(/_/g, ' ');
  }

  // 같은 id가 풀마다 다를 수 있으므로(beans 등) 파라미터가 쓰는 풀 안에서만 이미지를 찾는다
  function imageFor(param, id) {
    var imgs = vocab.images || {};
    for (var i = 0; i < param.pools.length; i++) {
      var pool = param.pools[i];
      if ((entities[pool] || []).indexOf(id) !== -1 && imgs[pool] && imgs[pool][id]) return imgs[pool][id];
    }
    return null;
  }

  function byLabel(a, b) {
    var x = a.label.toLowerCase(), y = b.label.toLowerCase();
    if (x !== y) return x < y ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  // 풀을 합치고 id 기준 중복 제거 후 표시 이름의 알파벳순으로 고정 (순서가 단서가 되지 않도록)
  function optionsFor(param) {
    var seen = {}, out = [];
    param.pools.forEach(function (pool) {
      (entities[pool] || []).forEach(function (id) {
        if (seen[id]) return;
        seen[id] = true;
        out.push({ id: id, label: labelFor(id), image: imageFor(param, id) });
      });
    });
    return out.sort(byLabel);
  }

  function newItem(verbId) {
    var params = {};
    verbsById[verbId].params.forEach(function (p) { params[p.name] = ''; });
    return { verb: verbId, params: params, t: { fresh: true } };
  }

  // ---------- Card timing (TIMING_SCHEMA_VERSION; see TIMING_DATA.md) ----------
  // Each card carries t = {seq, added_ms, edited_ms, origin, key}: ms since editing started at this checkpoint (t0).
  // origin: 'added' = made here with + Add step; 'restored' = brought back from an earlier prediction / carried over.
  // Stamped from recordHistory(), which every edit passes through. Undo/redo restores the stamps with the cards.
  var TIMING_SCHEMA_VERSION = 'timing-1';
  var trialSeq = 0;
  function cardKey(item) { return JSON.stringify([item.verb, item.params]); }
  function stampCards() {
    var now = Math.max(0, Math.round(performance.now() - t0));
    slots.forEach(function (item) {
      if (!item || !item.verb) return;
      var t = item.t;
      if (!t || t.seq !== trialSeq) {
        item.t = { seq: trialSeq, added_ms: now, edited_ms: now, origin: t && t.fresh ? 'added' : 'restored', key: cardKey(item) };
      } else if (t.key !== cardKey(item)) {
        t.edited_ms = now; t.key = cardKey(item);
      }
    });
  }
  function cardTimes() {
    stampCards();
    return slots.map(function (item, i) {
      var t = item && item.t;
      return { slot: i, added_ms: t ? t.added_ms : null, last_edit_ms: t ? t.edited_ms : null, origin: t ? t.origin : null };
    });
  }
  // cards without their timing stamps (stored predictions keep their earlier shape)
  function plainCards() {
    return slots.map(function (item) { return { verb: item.verb, params: JSON.parse(JSON.stringify(item.params)) }; });
  }

  function buildResponse() {
    return slots.map(function (item, i) {
      if (!item || !item.verb) return { slot: i, verb: null, params: {} };
      var params = {};
      verbsById[item.verb].params.forEach(function (p) {
        params[p.name] = item.params[p.name] || null;
      });
      return { slot: i, verb: item.verb, params: params };
    });
  }

  // ---------- 상태 표시줄 / 잠금 ----------

  // Status box: the current message, and (main study) the robot's goal + your job as two labelled rows under it, always on screen.
  function setStatus(text, isError) {
    var bar = $('status-bar');
    bar.textContent = '';
    bar.hidden = !text;
    bar.classList.toggle('error', !!isError);
    if (!text) return;
    var showGoal = !isError && !tutorialMode;
    if (showGoal && text.indexOf(ROBOT_TASK) === 0) text = text.slice(ROBOT_TASK.length).trim();   // the goal row below says it already
    var msg = document.createElement('div');
    msg.className = 'status-msg';
    msg.textContent = text;
    bar.appendChild(msg);
    if (!showGoal) return;
    var rows = document.createElement('dl');
    rows.className = 'status-goal';
    [['Robot\u2019s goal', 'Coffee making: the robot makes coffee.'], ['Your job', 'Predict what the robot will do.']].forEach(function (r) {
      var dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = r[0]; dd.textContent = r[1];
      rows.appendChild(dt); rows.appendChild(dd);
    });
    bar.appendChild(rows);
  }

  function setLocked(on) {
    locked = on;
    if (on) { closePicker(); closeConfirm(false); }
    $('toolbox').classList.toggle('locked', on);
    $('timeline-area').classList.toggle('locked', on);
  }

  // ---------- 부모(Qualtrics) 송신 ----------

  // targetOrigin은 config에서만 읽는다. "*"는 devMode에서만 허용.
  function sendToParent(msg) {
    if (tutorialMode) msg.phase = 'tutorial';
    noteCollected(msg);
    var target = config.targetOrigin;
    var parentOrigin = location.ancestorOrigins && location.ancestorOrigins[0];
    if (!parentOrigin && document.referrer) parentOrigin = new URL(document.referrer).origin;
    if (config.allowedOrigins.indexOf(parentOrigin) !== -1) target = parentOrigin;
    if (!target || (target === '*' && !config.devMode)) {
      console.error('postMessage not sent: invalid targetOrigin');
      return;
    }
    if (window.parent === window) {
      console.log('no parent window; message not sent', JSON.stringify(msg));
      return;
    }
    window.parent.postMessage(msg, target);
  }

  // ---------- Batch collector: the same messages Qualtrics gets, sent to the collection server at Start/Next, Submit and the end ----------
  // Qualtrics keeps them only after its own Next at the end of the page; these batches survive a participant who leaves earlier.

  function noteCollected(msg) {
    if (!collector || !msg) return;
    try { msg = JSON.parse(JSON.stringify(msg)); } catch (e) { return; }   // as it was at sending time (metrics keeps changing)
    if (msg.type === 'unity_ready') collected.ready = msg;
    else if (msg.type === 'response_submitted' && /^cp[1-3]$/.test(msg.checkpoint_id)) collected[msg.checkpoint_id] = msg;
    else if (msg.type === 'run_complete') collected.run_complete = msg;
    else if (msg.type === 'unity_error') collected.unity_error = msg;
  }

  function collect(trigger) {
    if (!collector) return;
    try {
      var cp = unity && unity.cp ? 'cp' + unity.cp.index : '';
      collected.timeline.push({ trigger: trigger, checkpoint_id: cp, utc: new Date().toISOString() });
      collector.send(trigger, cp, JSON.parse(JSON.stringify(collected)));
    } catch (e) { console.warn('collector: batch not sent', e); }
  }

  function startCollector(q, pid, variant, drones, scene) {
    if (!config.collectorUrl || tutorialMode || !window.HriCollector) return;
    try {
      var store;
      try { store = window.localStorage; store.getItem('x'); }
      catch (e) { var mem = {}; store = { getItem: function (k) { return mem[k] || null; }, setItem: function (k, v) { mem[k] = String(v); } }; }
      collector = window.HriCollector.createCollector({
        url: config.collectorUrl, storage: store, fetch: window.fetch.bind(window),
        beacon: navigator.sendBeacon ? navigator.sendBeacon.bind(navigator) : null,
        ids: { response_id: q.get('response_id') || '', pid: pid, variant: variant, drones: drones, scene: scene || '',
          layout: q.get('layout') || '', panel_version: APP_VERSION }
      });
      window.collector = collector;   // researcher-only console check: collector.stats, collector.pending()
      window.addEventListener('pagehide', function () { collect('pagehide'); collector.pagehide(); });
    } catch (e) { collector = null; console.warn('collector off', e); }
  }

  function postToUnity(msg) {
    unity.frame.contentWindow.postMessage(msg, unity.origin);
  }

  function showDebug(response) {
    if (!(config.devMode && new URLSearchParams(location.search).get('debug') === '1')) return;
    var pre = $('debug-out');
    if (!pre) {
      pre = document.createElement('pre');
      pre.id = 'debug-out';
      $('main').appendChild(pre);
    }
    pre.textContent = JSON.stringify({ response: response, metrics: metrics }, null, 2);
  }

  // ---------- Submit confirmation (in-page dialog: window.confirm is blocked in the cross-origin Qualtrics iframe) ----------
  // Writing time keeps running while the dialog is open; the real submit happens only on "Yes, submit".

  function openConfirm() {
    if (practiceFreePlay) return;
    if (!editable() || confirmOpen || $('submit-btn').disabled) return;
    if (coach && !coach.allowSubmit()) { coach.nudge(); return; }
    confirmOpen = true;
    var n = slots.length, miss = missingFields(), empty = n === 0, restore = empty && canRestorePrevious();
    // Empty prediction: it cannot be submitted. From checkpoint 2 on, point to Restore Previous Prediction (also offered here).
    $('confirm').classList.toggle('empty', empty);
    $('confirm-title').textContent = empty ? 'Your prediction is empty' : 'Submit this prediction?';
    $('confirm-text').textContent = empty ? 'You need at least one action to submit.' : 'You cannot change it afterwards.';
    $('confirm-count').textContent = !empty ? 'Your prediction has ' + n + (n === 1 ? ' step.' : ' steps.')
      : restore ? 'Press Restore Previous Prediction to bring back the prediction you submitted last time, then update it.'
      : 'Add the actions you think the robot will perform, then submit.';
    $('confirm-yes').hidden = empty;
    $('confirm-restore').hidden = !restore;
    $('confirm-back').textContent = empty ? 'Go back' : 'Go back and edit';
    if (studyLog && empty) studyLog.record('submit_empty_blocked', { restore_offered: restore });
    document.querySelectorAll('#timeline .step-row').forEach(function (row, i) {
      row.classList.toggle('missing', miss.some(function (m) { return m.index === i; }));
    });
    $('confirm').hidden = false;
    $('panel').inert = true;
    updateSceneInteractive();   // nothing behind the dialog (cards, Unity) can be clicked or focused
    if (studyLog) studyLog.record('submit_confirm_open', {steps: n});
    $('confirm-back').focus();
  }

  // cancelled = the participant went back to edit (counted and logged); false = closed by the app (submit / lock)
  function closeConfirm(cancelled) {
    if (!confirmOpen) return;
    confirmOpen = false;
    $('confirm').hidden = true;
    $('panel').inert = false;
    updateSceneInteractive();
    if (cancelled) {
      if (metrics) metrics.submit_cancel_count++;
      if (studyLog) studyLog.record('submit_confirm_cancel', {steps: slots.length});
      $('submit-btn').focus();
    }
  }

  // checkpoint 2 and 3: the Restore Previous Prediction button is shown and there is a submitted prediction to bring back
  function canRestorePrevious() {
    return !$('restore-previous').hidden && !!(metrics && metrics.previous_prediction && metrics.previous_prediction.length);
  }

  function confirmSubmit() {
    if (!confirmOpen || !slots.length) return;
    closeConfirm(false);
    var wasSubmitted = submitted;
    submit();
    if (!wasSubmitted && submitted) tutorialEvent('submit');
  }

  function submit() {
    if (!editable() || practiceFreePlay || !slots.length) return;   // never submit an empty prediction
    if (coach && !coach.allowSubmit()) { coach.nudge(); return; }
    if (plantPractice) { finishPracticePlan(); return; }
    var submittedUtc = new Date().toISOString();
    submitted = true;
    metrics.timing_schema_version = TIMING_SCHEMA_VERSION;
    metrics.submitted_at = submittedUtc;
    metrics.card_times = cardTimes();   // one per card, same order as the response
    metrics.tutorial = readTutorialTimes();   // {started_at, ended_at, duration_ms, skipped, tutorial_kind} or null
    metrics.total_ms = Math.round(performance.now() - t0);
    metrics.response_time_ms = metrics.total_ms;   // prediction-editing time: from dismissing the checkpoint instruction to Submit
    metrics.checkpoint_total_ms = metrics.response_time_ms + (metrics.instructions_ms || 0);   // incl. the instruction popups
    metrics.cards_removed = metrics.delete_count;
    metrics.cards_reordered = metrics.move_count;
    if (studyLog) Object.assign(metrics, studyLog.submit(buildResponse()));
    closePicker();
    metrics.response_vocabulary_version = vocab.response_vocabulary_version || 'legacy';
    var response = buildResponse();
    if (unity && !tutorialMode) {
      checkpointSubmissions[unity.cp.index] = plainCards();
      metrics.final_prediction = plainCards();
    }
    render();   // 제출 후 잠금 상태 반영 (Submit 비활성화, Toolbox 흐리게)
    showDebug(response);
    if (unity) {
      sendToParent({
        type: 'response_submitted',
        trial_id: unity.pid,
        checkpoint_id: 'cp' + unity.cp.index,
        response: response,
        metrics: metrics,
        variant_id: unity.variant_id,
        drone_count: unity.drone_count,
        unity: unity.cp
      });
      collect('submit');
      postToUnity({ source: 'hri_qualtrics', type: 'resume', pid: unity.pid, index: unity.cp.index,
        submitted_utc: submittedUtc });
      setLocked(true);
      setStatus('Thanks! Watch the robot...');
      replayRecording(true);
    } else {
      sendToParent({
        type: 'response_submitted',
        trial_id: trial.trial_id,
        checkpoint_id: trial.checkpoint_id,
        response: response,
        metrics: metrics
      });
    }
  }

  // ---------- 레거시 모드: 부모가 checkpoint 메시지를 보낸다 ----------

  function isStringArray(a) {
    return Array.isArray(a) && a.every(function (x) { return typeof x === 'string'; });
  }

  function validCheckpoint(m) {
    var ent = m.entities;
    if (!((m.n == null || (Number.isInteger(m.n) && m.n >= 1)) && ent && typeof ent === 'object')) return false;
    return Object.keys(ent).every(function (k) {
      return !Object.prototype.hasOwnProperty.call(vocab.pools, k) || isStringArray(ent[k]);
    });
  }

  function startCheckpoint(m) {
    trial.trial_id = m.trial_id;
    trial.checkpoint_id = m.checkpoint_id;
    // vocab.pools 위에 메시지의 엔티티를 덮어쓴다 (vocab에 있는 풀 이름만)
    entities = {};
    Object.keys(vocab.pools).forEach(function (k) {
      entities[k] = Object.prototype.hasOwnProperty.call(m.entities, k) ? m.entities[k] : vocab.pools[k];
    });
    startTrial(m.n, false);
    closePicker();
    var dbg = $('debug-out');
    if (dbg) dbg.remove();
    render();
    $('panel').hidden = false;
  }

  function handleParentMessage(event) {
    if (config.allowedOrigins.indexOf(event.origin) === -1) return;
    if (event.source !== window.parent) return;
    var m = event.data;
    if (m && m.type === 'study_log_ack' && Array.isArray(m.event_ids)) {
      if (studyLog) studyLog.acknowledge(m.event_ids);
      return;
    }
    if (!m || typeof m !== 'object' || m.type !== 'checkpoint') return;
    if (!validCheckpoint(m)) {
      console.warn('invalid checkpoint message ignored');
      return;
    }
    startCheckpoint(m);
  }

  // ---------- Unity 모드 ----------

  function handleUnityMessage(event) {
    if (event.source !== unity.frame.contentWindow || event.origin !== unity.origin) return;
    var d = event.data;
    if (typeof d === 'string') {
      try { d = JSON.parse(d); } catch (err) { return; }
    }
    if (!d || typeof d !== 'object' || d.source !== 'hri_unity' || String(d.pid) !== unity.pid) return;
    if (['run_started', 'checkpoint_shown', 'checkpoint_submitted', 'checkpoint_resumed', 'run_completed', 'run_aborted'].indexOf(d.type) !== -1) {
      // Acknowledge only after our outbox is persisted locally. This is NOT a server-save acknowledgement.
      if (studyLog && studyLog.record(d.type, d))
        postToUnity({source: 'hri_qualtrics', type: 'event_ack', pid: unity.pid, run_id: d.run_id, event_id: d.event_id});
      if (d.type === 'run_completed' || d.type === 'run_aborted') onUnityComplete(d);
      return;
    }
    if (studyLog && ['ready', 'run_complete', 'error', 'item_clicked']   // hover is not logged (study decision 2026-11-14)
      .indexOf(d.type) !== -1) studyLog.record('unity_' + d.type, d);
    if (d.type === 'ready') onUnityReady(d);
    else if (d.type === 'checkpoint') onUnityCheckpoint(d);
    else if (d.type === 'run_complete') onUnityComplete(d);
    else if (d.type === 'error') onUnityError(String(d.message));
    else if (d.type === 'item_clicked') onUnityItemClicked(String(d.id || ''));
    else if (d.type === 'step_done') onUnityStepDone(d);
  }

  // Unity 화면 안의 물건을 클릭하면 지금 빈칸에 채운다 (board 모드)
  var pickNoteTimer = null;
  function pickNote(text) {
    var el = $('places-prompt');
    el.textContent = text;
    el.classList.add('pick-warn');
    clearTimeout(pickNoteTimer);   // the note stays until the participant's next action (clearPickNote), so it is not missed
  }
  function clearPickNote() { $('places-prompt').classList.remove('pick-warn'); }
  // Unity can report ONE physical click several times within a few milliseconds (several updates share one input snapshot).
  // The first counts, the repeats are dropped: otherwise the repeats hit "no blank selected" and show a false warning.
  var lastPick = { id: '', t: 0 };
  function onUnityItemClicked(id) {
    var now = performance.now();
    if (id === lastPick.id && now - lastPick.t < 300) return;
    lastPick = { id: id, t: now };
    if (studyLog) studyLog.record("item_pick_attempt", {id: id, editable: editable(), target: currentTarget()});
    function outcome(reason) { if (studyLog) studyLog.record('item_pick_result', {id: id, result: reason}); }
    if (inputMode !== 'board' || !editable() || confirmOpen) { outcome('not_editable'); return; }   // no edits behind the submit dialog
    var key = conceptKey(id);
    var item = boardItems().filter(function (o) { return o.id === key; })[0];
    if (!item) { outcome('unknown_item'); return; }   // 어휘에 없는 물건은 무시
    var target = currentTarget();
    if (!target) { outcome('no_target'); metrics.unity_pick_rejected++; pickNote('Choose an action below first, then click ' + item.label + ' in the simulation.'); return; }
    if (fillSlot(target, key)) { outcome('accepted'); metrics.unity_pick_count++; markFirstDrag(); return; }
    var hint = clickHint(key, target);
    if (hint) { outcome('incompatible_item'); metrics.unity_pick_rejected++; pickNote(hint); return; }
    outcome('incompatible_item');
    metrics.unity_pick_rejected++;
    pickNote(item.label + ' does not fit step ' + (target.index + 1) + ' (' + verbsById[slots[target.index].verb].label + ').');
  }

  function onUnityReady(d) {
    if (unity.readySeen) return;
    unity.readySeen = true;
    // Unity sends the aspect (width / height) of the pixel-art scene it frames; the Unity box takes that shape (no sky/ground margins)
    if (typeof d.scene_aspect === 'number' && d.scene_aspect > 0.4 && d.scene_aspect < 3) {
      $('panel').style.setProperty('--unity-aspect', String(d.scene_aspect));   // #panel: the grid columns need it too
    }
    // the assignment must be what Unity really runs: drones and (new builds) the kitchen scene
    var q = new URLSearchParams(location.search), wantScene = q.get('scene'), wantDrones = Number(q.get('drones'));
    var sceneName = { '1': 'CoffeeKitchen_v1', '2': 'CoffeeKitchen_v2' }[wantScene];
    if (d.drone_count !== wantDrones || (sceneName && typeof d.scene === 'string' && d.scene !== sceneName)) {
      onUnityError('assignment mismatch (drones ' + d.drone_count + '/' + wantDrones + ', scene ' + d.scene + '/' + sceneName + ')');
      return;
    }
    unity.variant_id = d.variant_id;
    unity.drone_count = d.drone_count;
    sendToParent({
      type: 'unity_ready',
      scene: typeof d.scene === 'string' ? d.scene : null,   // null = old build (does not report its scene)
      scene_requested: wantScene,
      trial_id: unity.pid,
      variant_id: d.variant_id,
      drone_count: d.drone_count,
      layout_seed: d.layout_seed,
      build_version: d.build_version,
      plan_sha256: d.plan_sha256,
      plan_step_count: d.plan_step_count
    });
    collect('ready');
    // every main-study path (incl. a reload with practice_done, or no practice at all) sees the robot's goal as it starts
    setStatus(tutorialMode ? 'Watch the robot...' : ROBOT_TASK + ' Watch the robot...');
    replayRecording(true);
  }

  function onUnityCheckpoint(d) {
    if (!Number.isInteger(d.index) || d.index < 1 || !Number.isInteger(d.total) || d.total < d.index) {
      console.warn('invalid unity checkpoint ignored');
      return;
    }
    if (d.index <= unity.lastIndex) return;   // 중복/되돌아간 체크포인트는 무시
    unity.lastIndex = d.index;
    replayRecording(false);
    replayMark('Checkpoint ' + d.index, 'checkpoint');
    unity.cp = {
      index: d.index,
      total: d.total,
      robot_step_index: d.robot_step_index,
      robot_place: d.robot_place,
      drones_shown: d.drones_shown,
      drone_places_shown: d.drone_places_shown,
      checkpoint_id: d.checkpoint_id,
      visible_marker_count: d.visible_marker_count,
      drone_markers: d.drone_markers,
      utc: d.utc
    };
    if (studyLog) studyLog.record('unity_checkpoint', d);
    // main study: every checkpoint starts with an EMPTY prediction; "Restore Previous Prediction" brings back the last
    // submitted one (researcher request 2026-11-30). The UI tutorial keeps its plan: its step 8 practises deleting a step.
    var previous = checkpointSubmissions[d.index - 1] || [];
    startTrial(unity.maxSteps, tutorialMode && d.index > 1);
    metrics.previous_prediction = JSON.parse(JSON.stringify(previous));
    metrics.initial_cards = JSON.parse(JSON.stringify(slots));
    $('restore-previous').hidden = d.index === 1 || tutorialMode;
    $('previous-submission').hidden = d.index === 1 || tutorialMode;
    $('previous-submission').open = false;
    closeClearPop();
    $('previous-cards').replaceChildren();
    previous.forEach(function (card) {
      var li = document.createElement('li');
      li.textContent = [card.verb].concat(Object.keys(card.params || {}).map(function (key) {
        return card.params[key] ? labelFor(card.params[key]) : '(unspecified)';
      })).join(' — ');
      $('previous-cards').appendChild(li);
    });
    // 공변량: 보여 준 드론(방문) 수와 그중 서로 다른 장소 수
    var places = Array.isArray(d.drone_places_shown) ? d.drone_places_shown : [];
    // drones_shown counts represented visits; visible_marker_count counts actually visible drone markers.
    metrics.drones_shown = typeof d.drones_shown === 'number' ? d.drones_shown : null;
    metrics.visible_marker_count = typeof d.visible_marker_count === 'number' ? d.visible_marker_count : null;
    metrics.visits_shown = places.length;
    metrics.checkpoint_id = 'cp' + d.index;
    metrics.robot_step_index = d.robot_step_index;
    metrics.visible_drone_count = metrics.visible_marker_count;
    metrics.represented_future_visits = metrics.drones_shown;
    metrics.distinct_places_shown = places.filter(function (p, i) { return places.indexOf(p) === i; }).length;
    metrics.steps_done_count = renderDone(d.steps_done);
    closePicker();
    var dbg = $('debug-out');
    if (dbg) dbg.remove();
    setLocked(false);
    render();
    $('status-bar').dataset.checkpoint = String(d.index);
    $('submit-btn').textContent = d.index === 1 ? 'Submit Prediction' : 'Submit Updated Prediction';
    if (tutorialMode || plantPractice) {
      setStatus(CP_INSTRUCTIONS[d.index] ? CP_INSTRUCTIONS[d.index].short : 'Predict the robot\u2019s future actions in order, then submit.');
    } else {
      // the robot stopped: a Next button first (no popup appears on its own), then the instructions.
      // editing (and response_time_ms) starts when the instruction is dismissed; instruction_modal_ms = time on the modal
      setLocked(true);
      var openedAt;
      var startEditing = function () {
        t0 = performance.now();
        metrics.editing_started_at = new Date().toISOString();
        metrics.instructions_ms = Math.round(t0 - openedAt);
        setLocked(false);
        render();
      };
      var cpIndex = d.index;
      // the first checkpoint comes before the robot has done anything: Start, not Next
      showSceneNext(cpIndex === 1 ? 'Start \u2192' : 'Next \u2192', cpIndex === 1 ? 'The robot is about to start. Click Start to begin.'
        : 'The robot stopped at a checkpoint. Click Next to continue.', function () {
        openedAt = performance.now();
        metrics.next_clicked_at = new Date().toISOString();   // Start / Next pressed: the instruction popup opens
        if (cpIndex === 1) {
          // the task and what the drones mean (or that there are none) in one popup, then the checkpoint instruction
          var dr = unity.drone_count > 0;
          practiceMessage(EXPERIMENT_TASK + '\n\n' + (dr ? DRONE_TEXT : NO_DRONE_TEXT), { blocks: EXPERIMENT_TASK_BLOCKS.concat(
            [{ h: dr ? 'Drones' : 'No drones in your condition' }], dr ? DRONE_BLOCKS : NO_DRONE_BLOCKS),
            title: 'Your Task', flow: true, ok: 'Next', status: ROBOT_TASK + ' Read the task.', then: function () {
              showCheckpointInstruction(1, startEditing);
            } });
        } else showCheckpointInstruction(cpIndex, startEditing);
      }, cpIndex === 1);
    }
    tutorialEvent('checkpoint:' + d.index);   // 번호는 화면에 보이지 않는다 (테스트용 표식)
  }

  // ---------- "The robot has done so far" (read-only) ----------
  // Unity sends only the steps it has ALREADY executed (array positions < robot_step_index). The panel never loads
  // variants.json, so it cannot show future steps. Old builds send no steps_done: the section stays hidden.
  function verbForUnity(name) {
    var key = String(name).toLowerCase();
    return allVerbs.filter(function (v) { return v.id === key || String(v.label).toLowerCase() === key || v.id === key.replace(/ /g, '_'); })[0] || null;
  }

  function validDoneStep(s) {
    return !!(s && typeof s === 'object' && typeof s.verb === 'string' && s.verb && isStringArray(s.args));
  }

  function doneKey(s) { return s.verb + '|' + s.args.join('|'); }

  // One item: label only (no picture). Unknown ids are shown as raw text.
  function doneItem(id) {
    var span = document.createElement('span');
    span.className = 'done-item';
    span.appendChild(document.createTextNode(vocab.labels && vocab.labels[id] ? vocab.labels[id] : id));
    return span;
  }

  function doneRow(step, number, animate) {
    // Preserve execution/log indices; only translate participant-facing wording.
    if (String(step.verb).toLowerCase() === 'fill') {
      step = { verb: 'Pour', args: ['water', step.args[0]] };
    }
    var verb = verbForUnity(step.verb);
    var li = document.createElement('li');
    li.className = 'done-row verb-' + (verb ? verb.id : 'other') + (animate ? ' done-new' : '');
    var num = document.createElement('span');
    num.className = 'done-num';
    num.textContent = String(number);
    var verbEl = document.createElement('span');
    verbEl.className = 'done-verb';
    verbEl.textContent = verb ? verb.label : step.verb;
    var what = document.createElement('span');
    what.className = 'done-what';
    step.args.forEach(function (id, k) {
      var p = verb && verb.params[k];
      if (k > 0) {
        var join = document.createElement('span');
        join.className = 'done-join';
        join.textContent = ' ' + (p && p.name === 'target' ? (id === 'maker' ? 'into the' : 'into') : p && p.name === 'location' ? 'at' : '') + ' ';
        what.appendChild(join);
      }
      // Execution uses the source container; describe its contents to participants.
      if (verb && verb.id === 'pour' && k === 0 && id === 'pot' && step.args[1] === 'maker') id = 'water';
      what.appendChild(doneItem(id));
    });
    li.appendChild(num);
    li.appendChild(verbEl);
    li.appendChild(what);
    return li;
  }

  // Rows currently shown, in order (doneKey of each). Used to add only NEW rows (animated) instead of redrawing.
  var doneShown = [];

  function updateDoneCount() {
    var c = $('done-count');
    if (c) c.textContent = doneShown.length ? doneShown.length + (doneShown.length === 1 ? ' step' : ' steps') : '';
  }

  function markLatest() {
    var list = $('done-list');
    Array.prototype.forEach.call(list.querySelectorAll('.done-row.latest'), function (r) { r.classList.remove('latest'); });
    var rows = list.querySelectorAll('.done-row');
    if (rows.length) rows[rows.length - 1].classList.add('latest');
  }

  function appendDone(step, animate) {
    var list = $('done-list');
    var empty = list.querySelector('.done-empty');
    if (empty) empty.remove();
    doneShown.push(doneKey(step));
    list.appendChild(doneRow(step, doneShown.length, animate));
    markLatest();
    updateDoneCount();
    list.scrollTop = list.scrollHeight;   // newest step in view
  }

  // Full list from a checkpoint (source of truth). If what is shown is a prefix of it, only the missing rows are added.
  // Returns the number of valid steps shown, or null when the message has no steps_done (section hidden).
  function renderDone(raw) {
    var area = $('done-area'), list = $('done-list');
    if (!Array.isArray(raw)) { area.hidden = true; return null; }
    var steps = raw.filter(validDoneStep).slice(0, 200);
    var keys = steps.map(doneKey);
    var isPrefix = doneShown.length <= keys.length && doneShown.every(function (k, i) { return k === keys[i]; });
    if (!isPrefix) { doneShown = []; list.textContent = ''; }
    steps.slice(doneShown.length).forEach(function (s) { appendDone(s, isPrefix && doneShown.length > 0); });
    if (!steps.length) {
      list.textContent = '';
      var empty = document.createElement('li');
      empty.className = 'done-empty';
      empty.textContent = 'Nothing yet - the robot is about to start.';
      list.appendChild(empty);
      updateDoneCount();
    }
    area.hidden = false;
    return steps.length;
  }

  // Live: Unity sends one step_done right after the robot finishes each step (never future steps). Add that row now.
  function onUnityStepDone(d) {
    if (!validDoneStep(d.step) || !Number.isInteger(d.done_count) || d.done_count < 1) return;
    if (d.done_count <= doneShown.length) return;   // already shown (repeat or covered by a checkpoint)
    if (doneShown.length >= 200) return;
    $('done-area').hidden = false;
    appendDone(d.step, true);
    var row = $('done-list').lastElementChild;
    if (row) replayMark((row.querySelector('.done-verb').textContent + ' ' + row.querySelector('.done-what').textContent)
      .replace(/\s+/g, ' ').replace(/\b([\w ]+?) \1\b/g, '$1').trim());   // "Grab Pot Pot" -> "Grab Pot"
  }


  function onUnityComplete(d) {
    if (unity.completeSeen) return;
    unity.completeSeen = true;
    replayRecording(false);
    tutorialEvent('complete');
    // the panel's own clock, added beside Unity's log (Qualtrics stores the whole run_log in __js_run_log)
    var runLog = d.run_log && typeof d.run_log === 'object'
      ? Object.assign({}, d.run_log, { panel_timing: { timing_schema_version: TIMING_SCHEMA_VERSION, run_completed_at: new Date().toISOString() } })
      : d.run_log;
    sendToParent({ type: 'run_complete', trial_id: unity.pid, run_log: runLog });
    collect('run_complete');
    setLocked(true);
    setStatus(d.run_log && d.run_log.run_status === 'aborted'
      ? 'The run was stopped. You can continue.'
      : 'The study has finished. Please scroll down and click Next to continue.');
    delete $('status-bar').dataset.checkpoint;   // no "Click to see the full instructions" after the end
  }

  function onUnityError(message) {
    replayRecording(false);
    sendToParent({ type: 'unity_error', trial_id: unity.pid, message: message });
    collect('unity_error');
    setLocked(true);
    setStatus('Something went wrong: ' + message, true);
  }

  function setupUnity(q) {
    var pid = q.get('pid'), drones = q.get('drones'), variant = q.get('variant');
    unityMode = true;
    $('panel').hidden = false;
    setLocked(true);
    render();   // 로딩 중에도 (잠긴 채로) 타임라인과 타일이 보이도록
    var scene = q.get('scene');   // kitchen scene: '1' = CoffeeKitchen_v1, '2' = CoffeeKitchen_v2; missing = Unity's first scene (old links)
    var pairOk = tutorialMode ? (variant === 'T1' && drones === '0') : (/^[0-7]$/.test(drones) && /^P[1-3]$/.test(variant) && (scene === null || /^[12]$/.test(scene)));
    if (!pairOk) {
      sendToParent({ type: 'unity_error', trial_id: pid, message: 'invalid drones/variant parameters' });
      setStatus('Setup error: invalid study parameters.', true);
      return;
    }
    var url = new URL(config.unityUrl, location.href);
    url.searchParams.set('drones', drones);
    url.searchParams.set('variant', variant);
    url.searchParams.set('pid', pid);
    url.searchParams.set('host', location.origin);
    url.searchParams.set('v', BUILD_V);   // new Unity build -> new URLs, so browsers never mix cached old and new build files
    if (/^\d+$/.test(q.get('layout') || '')) url.searchParams.set('layout', q.get('layout'));
    if (scene && !tutorialMode) url.searchParams.set('scene', scene);

    var frame = document.createElement('iframe');
    frame.title = 'Robot simulation';
    frame.allow = 'autoplay';
    frame.src = url.href;
    var area = $('unity-area');
    area.textContent = '';
    area.classList.add('has-frame');
    area.appendChild(frame);
    startReplay(frame, '#unity-canvas');

    var cap = parseInt(config.maxSteps, 10);
    unity = {
      pid: pid,
      frame: frame,
      origin: url.origin,
      maxSteps: cap > 0 ? cap : Infinity,
      variant_id: variant,
      drone_count: parseInt(drones, 10),
      readySeen: false,
      lastIndex: 0,
      cp: null
    };
    startCollector(q, pid, variant, drones, scene);
    setStatus('Loading the simulation...');
  }

  // 리스너는 즉시 등록하고, config 로딩 전 메시지는 보관했다가 처리
  window.addEventListener('message', function (event) {
    if (ready) routeMessage(event);
    else pendingMessages.push(event);
  });

  function routeMessage(event) {
    if (unityMode) { if (unity) handleUnityMessage(event); }   // Unity 모드에서는 부모의 checkpoint를 무시
    else handleParentMessage(event);
  }

  function getN() {
    var raw = new URLSearchParams(location.search).get('n');
    var n = parseInt(raw, 10);
    return n >= 1 ? n : null;   // ?n= 이 없거나 잘못되면 제한 없음
  }

  // ---------- 화면: Toolbox / 카드 ----------

  function renderToolbox() {
    if (inputMode === 'places' || inputMode === 'board') { $('toolbox').hidden = true; return; }
    var box = $('toolbox-cards');
    $('side-note').textContent = inputMode === 'tiles'
      ? 'Click an action to add it to the timeline'
      : 'Click an action or drag it to the timeline';
    vocab.verbs.forEach(function (verb) {
      var card = document.createElement('div');
      card.className = 'card';
      card.dataset.verb = verb.id;
      card.textContent = verb.label;
      if (inputMode === 'dropdown') {
        card.draggable = true;
        card.addEventListener('dragstart', function (e) {
          if (!editable()) { e.preventDefault(); return; }
          markFirstDrag();
          e.dataTransfer.effectAllowed = 'copy';
          e.dataTransfer.setData('text/plain', JSON.stringify({ from: 'toolbox', verb: verb.id }));
        });
        card.addEventListener('click', function () { addCard(verb.id); });
      } else {
        card.addEventListener('click', function () { openAddPicker(verb.id); });
      }
      box.appendChild(card);
    });
  }

  function buildDropdownParam(item, param) {
    var wrap = document.createElement('div');
    wrap.className = 'param';
    var cap = document.createElement('span');
    cap.textContent = param.label;
    var sel = document.createElement('select');
    sel.setAttribute('aria-label', param.label);
    var ph = document.createElement('option');
    ph.value = '';
    ph.textContent = PLACEHOLDER;
    sel.appendChild(ph);
    optionsFor(param).forEach(function (opt) {
      var o = document.createElement('option');
      o.value = opt.id;
      o.textContent = opt.label;
      sel.appendChild(o);
    });
    sel.value = item.params[param.name] || '';
    sel.addEventListener('change', function () {
      if (!editable()) { sel.value = item.params[param.name] || ''; return; }
      metrics.param_change_count++;
      item.params[param.name] = sel.value;
      if (studyLog) studyLog.plan(buildResponse());
      recordHistory();
      updateStatus();
      updateSubmit();
    });
    wrap.appendChild(cap);
    wrap.appendChild(sel);
    return wrap;
  }

  function buildTileParam(item, index, paramIdx, param) {
    var wrap = document.createElement('div');
    wrap.className = 'param';
    var cap = document.createElement('span');
    cap.textContent = param.label;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'param-btn';
    var val = item.params[param.name];
    btn.textContent = val ? labelFor(val) : PLACEHOLDER;
    btn.classList.toggle('empty', !val);
    btn.addEventListener('click', function () { openEditPicker(index, paramIdx); });
    wrap.appendChild(cap);
    wrap.appendChild(btn);
    return wrap;
  }

  // 타임라인 카드를 드래그할 수 있게 한다 (순서 변경)
  function attachDrag(card, index) {
    card.draggable = true;
    card.addEventListener('dragstart', function (e) {
      if (!editable()) { e.preventDefault(); return; }
      markFirstDrag();
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', JSON.stringify({ from: 'slot', index: index }));
      dragKind = 'slot';
      // an open search list (portal) would cover the drop gaps: hide it while dragging (it is rebuilt by the next render)
      document.querySelectorAll('.slot-search-portal').forEach(function (menu) { menu.style.display = 'none'; });
      setTimeout(function () { card.classList.add('dragging'); }, 0);
    });
    card.addEventListener('dragend', function () { card.classList.remove('dragging'); dragKind = null; clearDropMarks(); });
  }

  // Board mode: the gap where a dragged card / action will land is shown as a bar (class drop-before / drop-after)
  function clearDropMarks() {
    document.querySelectorAll('#timeline .drop-before, #timeline .drop-after, #timeline .over').forEach(function (el) {
      el.classList.remove('drop-before', 'drop-after', 'over');
    });
    if (!dragKind) { dropGap = null; dropMids = null; }
  }

  function makeRemoveBtn(index) {
    var rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'remove-btn';
    rm.textContent = '×';
    rm.setAttribute('aria-label', 'Remove');
    rm.addEventListener('click', function () {
      if (!editable()) return;
      closePicker();
      metrics.delete_count++;
      activeSlot = null;
      insertAfter = null;
      slots.splice(index, 1);
      render();
      tutorialEvent('delete');
    });
    return rm;
  }

  function buildSlotCard(index) {
    if (inputMode === 'board') return buildBoardCard(index);
    var item = slots[index];
    var verb = verbsById[item.verb];
    var card = document.createElement('div');
    card.className = 'card slot-card';
    attachDrag(card, index);

    var head = document.createElement('div');
    head.className = 'card-head';
    var idx = document.createElement('span');
    idx.className = 'slot-index';
    idx.textContent = String(index + 1);
    var title = document.createElement('span');
    title.className = 'card-title';
    title.textContent = verb.label;
    head.appendChild(idx);
    head.appendChild(title);
    head.appendChild(makeRemoveBtn(index));
    card.appendChild(head);

    if (inputMode === 'places') {
      // 방문할 장소만 보여 주는 compact 카드: 이름 + 이미지
      var loc = item.params.location;
      title.textContent = labelFor(loc);
      card.classList.add('place-card');
      var src = imageFor(verb.params[0], loc);
      if (src) card.appendChild(makeImg(src, 'place-img'));
      return card;
    }

    verb.params.forEach(function (param, paramIdx) {
      card.appendChild(inputMode === 'tiles'
        ? buildTileParam(item, index, paramIdx, param)
        : buildDropdownParam(item, param));
    });
    return card;
  }

  function isFull() { return slots.length >= maxSteps; }

  // dropdown 모드: Toolbox 카드를 클릭하거나 타임라인 빈 곳에 놓으면 맨 뒤에 슬롯이 하나 늘어난다
  function addCard(verbId) {
    if (!editable() || isFull() || !verbsById[verbId]) return;
    markFirstDrag();
    slots.push(newItem(verbId));
    metrics.cards_added++;
    render();
    scrollTimelineToEnd();
  }

  function readDrag(e) {
    try { return JSON.parse(e.dataTransfer.getData('text/plain')); } catch (err) { return null; }
  }

  // 슬롯 위에 놓기: Toolbox 카드는 교체, 슬롯 카드는 맞바꿈
  function onDrop(targetIndex, e) {
    e.preventDefault();
    e.stopPropagation();
    if (!editable()) return;
    var data = readDrag(e);
    if (!data) return;
    if (data.from === 'toolbox') {
      if (inputMode !== 'dropdown' || !verbsById[data.verb]) return;
      closePicker();
      slots[targetIndex] = newItem(data.verb);
    } else if (data.from === 'slot') {
      if (data.index === targetIndex || !slots[data.index]) return;
      if (inputMode === 'board') { moveCard(data.index, targetIndex); return; }
      closePicker();
      var tmp = slots[targetIndex];
      slots[targetIndex] = slots[data.index];
      slots[data.index] = tmp;
      metrics.move_count++;
    } else {
      return;
    }
    render();
  }

  // Board: while a card or an action is dragged anywhere over the list, the nearest gap (by pointer height) is marked with a bar
  // and a placeholder space; near the top/bottom edge the list scrolls. Returns the gap number (0 = before the first card).
  // The card middles are measured once per drag (before any gap opens), so the opening gap does not move the targets.
  var dropGap = null, dropMids = null;
  function boardDragOver(e) {
    if (inputMode !== 'board' || dragKind === 'tile' || !dragKind) return;
    e.preventDefault();
    var tl = $('timeline'), rows = Array.prototype.slice.call(tl.querySelectorAll('.slot:not(.empty)'));
    if (!dropMids || dropMids.length !== rows.length) {
      clearDropMarks();
      dropMids = rows.map(function (row) { var rr = row.getBoundingClientRect(); return rr.top + rr.height / 2 + tl.scrollTop; });
    }
    var y = e.clientY + tl.scrollTop, gap = rows.length;
    for (var i = 0; i < dropMids.length; i++) if (y < dropMids[i]) { gap = i; break; }
    if (gap !== dropGap) {
      clearDropMarks();
      dropGap = gap;
      if (gap < rows.length) rows[gap].classList.add('drop-before');
      else if (rows.length) rows[rows.length - 1].classList.add('drop-after');
    }
    var box = tl.getBoundingClientRect(), edge = 36;
    if (e.clientY < box.top + edge) tl.scrollTop -= 14;
    else if (e.clientY > box.bottom - edge) tl.scrollTop += 14;
  }
  function onDropTimeline(e) {
    e.preventDefault();
    var gap = dropGap;
    dropGap = null; dropMids = null;
    clearDropMarks();
    dragKind = null;
    var data = readDrag(e);
    if (inputMode === 'board' && data && editable() && (data.from === 'slot' || data.from === 'verb')) {
      if (gap === null) gap = slots.length;
      if (data.from === 'slot') moveCard(data.index, gap); else addVerbStep(data.id, gap);
      return;
    }
    if (data && data.from === 'toolbox' && inputMode === 'dropdown') addCard(data.verb);
    if (data && data.from === 'verb' && inputMode === 'board') addVerbStep(data.id);
    if (data && data.from === 'tile' && inputMode === 'board') fillFromTile(data.id);
  }

  // ---------- 화면: tiles 선택창 ----------

  function openAddPicker(verbId) {
    if (!editable() || isFull() || !verbsById[verbId]) return;
    markFirstDrag();
    picker = { verb: verbId, step: 0, values: {}, edit: false, index: -1 };
    renderPicker();
  }

  function openEditPicker(index, paramIdx) {
    if (!editable() || !slots[index]) return;
    picker = { verb: slots[index].verb, step: paramIdx, values: null, edit: true, index: index };
    renderPicker();
  }

  function closePicker() {
    picker = null;
    renderPicker();
  }

  function pickTile(id) {
    if (!picker || !editable()) return;
    var verb = verbsById[picker.verb], param = verb.params[picker.step];
    if (picker.edit) {
      var item = slots[picker.index];
      if (item && item.params[param.name] !== id) {
        metrics.param_change_count++;
        item.params[param.name] = id;
      }
      closePicker();
      render();
      return;
    }
    metrics.param_change_count++;
    picker.values[param.name] = id;
    if (picker.step + 1 < verb.params.length) {
      picker.step++;
      renderPicker();
    } else {
      slots.push({ verb: picker.verb, params: picker.values });
      metrics.cards_added++;
      closePicker();
      render();
      scrollTimelineToEnd();
    }
  }

  function makeImg(src, className) {
    var img = document.createElement('img');
    img.alt = '';
    img.src = src;
    if (className) img.className = className;
    img.addEventListener('error', function () { img.remove(); });   // 로드 실패 시 이름만 남긴다
    return img;
  }

  function buildTile(opt, selected) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tile' + (selected ? ' selected' : '');
    btn.dataset.id = opt.id;
    if (opt.image) btn.appendChild(makeImg(opt.image));
    var label = document.createElement('span');
    label.textContent = opt.label;
    btn.appendChild(label);
    btn.addEventListener('click', function () { pickTile(opt.id); });
    return btn;
  }

  function renderPicker() {
    var box = $('picker');
    if (!picker) {
      box.hidden = true;
      $('picker-tiles').textContent = '';
      return;
    }
    var verb = verbsById[picker.verb], param = verb.params[picker.step];
    var title = verb.label + ' - ' + (param.prompt || param.label);
    if (!picker.edit && verb.params.length > 1) title += ' (' + (picker.step + 1) + ' of ' + verb.params.length + ')';
    $('picker-title').textContent = title;
    var current = picker.edit ? slots[picker.index].params[param.name] : null;
    var tiles = $('picker-tiles');
    tiles.textContent = '';
    optionsFor(param).forEach(function (opt) {
      tiles.appendChild(buildTile(opt, opt.id === current));
    });
    box.hidden = false;
  }

  // ---------- 화면: board 모드 (이미지 타일 + 카드마다 동사 선택) ----------

  function poolsHave(pools, id) {
    return pools.some(function (p) { return (entities[p] || []).indexOf(id) !== -1; });
  }

  // board 타일은 "대상" 단위로 하나: 장소 id와 물건 id가 같은 것을 가리키면(pot_st/pot, mug_st/mug, filter_st/filter)
  // 하나로 합친다. 대상 키 = id에서 _st를 뗀 값. 동사를 고르면 그 파라미터 풀에 있는 id로 바뀐다.
  // Unity 화면에서 물건을 클릭해 고르는 방식: config.pickInUnity가 true이고 Unity가 연결된 경우
  function pickInUnity() { return !!(config && config.pickInUnity && (unity || plantPractice)); }

  function conceptKey(id) { return String(id).replace(/_st$/, ''); }

  function conceptIds(key) {
    var out = [];
    Object.keys(entities).forEach(function (pool) {
      (entities[pool] || []).forEach(function (id) {
        if (conceptKey(id) === key && out.indexOf(id) === -1) out.push(id);
      });
    });
    return out;
  }

  // 표시 이름: 물건 쪽 이름(_st가 없는 id)을 우선
  function conceptLabel(key) {
    var ids = conceptIds(key);
    return labelFor(ids.indexOf(key) !== -1 ? key : ids[0] || key);
  }

  function conceptImage(key) {
    var imgs = vocab.images || {}, pools = Object.keys(entities), ids = conceptIds(key);
    for (var i = 0; i < pools.length; i++) {
      for (var j = 0; j < ids.length; j++) {
        var pool = pools[i], id = ids[j];
        if ((entities[pool] || []).indexOf(id) !== -1 && imgs[pool] && imgs[pool][id]) return imgs[pool][id];
      }
    }
    return null;
  }

  // 파라미터 풀에 들어 있는 이 대상의 id (없으면 null)
  function conceptIdFor(key, param) {
    var ids = conceptIds(key);
    for (var i = 0; i < ids.length; i++) if (poolsHave(param.pools, ids[i])) return ids[i];
    return null;
  }

  // 타일 목록: 어떤 동사의 첫 파라미터가 될 수 있는 대상, 이름 알파벳순, 중복 없이 한 목록
  function boardItems() {
    var seen = {}, out = [];
    vocab.verbs.forEach(function (v) {
      // 모든 파라미터의 풀: 동작 먼저 방식에서는 어떤 빈칸에 들어가는 대상이든 타일로 고를 수 있어야 한다 (예: Place → Counter)
      [].concat.apply([], v.params.map(function (p) { return p.pools; })).forEach(function (pool) {
        (entities[pool] || []).forEach(function (id) {
          var key = conceptKey(id);
          if (seen[key]) return;
          seen[key] = true;
          out.push({ id: key, label: conceptLabel(key), image: conceptImage(key) });
        });
      });
    });
    return out.sort(byLabel);
  }

  // 순서 변경: from의 카드를 빼서 to 위치에 끼워 넣는다
  // 같은 대상이 연속된 단계들을 카드 하나(그룹)로 묶는다. 데이터는 단계 단위 그대로.
  // 카드 하나 = 단계 하나 (동작 1개 + 대상)
  function boardGroups() {
    return slots.map(function (item, i) { return { start: i, len: 1 }; });
  }

  // 순서 변경: from의 카드를 빼서 insertion 자리(카드 사이 틈의 번호: 0 = 맨 앞, slots.length = 맨 뒤)에 끼운다.
  // 화면에 표시된 틈과 정확히 같은 자리에 들어간다. 자리가 그대로면 아무것도 하지 않는다 (move_count도 세지 않음).
  function moveCard(from, insertion) {
    if (!editable() || from < 0 || from >= slots.length) return;
    var at = insertion > from ? insertion - 1 : insertion;
    if (at < 0) at = 0;
    if (at > slots.length - 1) at = slots.length - 1;
    if (at === from) return;
    var moving = slots.splice(from, 1)[0];
    slots.splice(at, 0, moving);
    metrics.move_count++;
    tutorialEvent('move');
    activeSlot = null;
    insertAfter = null;
    render();
  }

  // What is being dragged right now ('slot' | 'verb' | 'tile'). dataTransfer cannot be read during dragover.
  var dragKind = null;

  // Pointer in the upper half of a card = the gap before it, lower half = the gap after it
  function dropHalf(slot, e) {
    var r = slot.getBoundingClientRect();
    return typeof e.clientY === 'number' && e.clientY > r.top + r.height / 2 ? 'after' : 'before';
  }

  function renderBoardTimeline(tl) {
    var groups = boardGroups();
    groups.forEach(function (g, gi) {
      var slot = document.createElement('div');
      slot.className = 'slot';
      slot.dataset.slot = g.start;
      slot.dataset.len = g.len;
      slot.appendChild(buildBoardCard(g, gi));
      slot.addEventListener('dragover', function (e) {
        // cards and actions: handled by the whole list (nearest gap, see boardDragOver); a picture fills the current blank
        if (dragKind !== 'tile') return;
        e.preventDefault();
        clearDropMarks();
        slot.classList.add('over');
      });
      slot.addEventListener('dragleave', function (e) {
        if (e.relatedTarget && slot.contains(e.relatedTarget)) return;
        slot.classList.remove('over', 'drop-before', 'drop-after');
      });
      slot.addEventListener('drop', function (e) {
        if (dragKind !== 'tile') return;   // the list's drop handler places cards/actions in the marked gap
        e.preventDefault();
        e.stopPropagation();
        clearDropMarks();
        dragKind = null;
        var data = readDrag(e);
        if (editable() && data && data.from === 'tile') fillFromTile(data.id);
      });
      tl.appendChild(slot);
    });
    // 빈 자리는 하나만: 카드가 없으면 전체 폭 안내, 있으면 마지막 카드 뒤에 + 칸 (화면 폭과 무관하게 여백이 안 남는다)
    tl.appendChild(buildGhost(groups.length));
    // 새 단계가 보이도록 오른쪽 끝으로
    if (popIndex >= 0) setTimeout(function () { tl.scrollLeft = tl.scrollWidth; }, 0);
  }

  function buildBoardSelect(className, placeholder, opts, value, onChange) {
    var sel = document.createElement('select');
    sel.className = className;
    sel.setAttribute('aria-label', placeholder);
    var ph = document.createElement('option');
    ph.value = '';
    ph.textContent = placeholder;
    ph.hidden = !!value;   // 이미 골랐으면 빈 선택지는 숨긴다
    sel.appendChild(ph);
    opts.forEach(function (opt) {
      var o = document.createElement('option');
      o.value = opt.id;
      o.textContent = opt.label;
      sel.appendChild(o);
    });
    sel.value = value || '';
    sel.addEventListener('change', function () {
      if (!editable()) { sel.value = value || ''; return; }
      if (sel.value !== (value || '')) onChange(sel.value);
    });
    return sel;
  }

  // ---- board: 동작을 먼저 고르고, 그림으로 빈칸(대상)을 채운다 ----
  function newStep(verbId) {
    var item = { verb: verbId, params: {} };
    verbsById[verbId].params.forEach(function (p) { item.params[p.name] = ''; });
    return item;
  }

  function paramOf(index, name) {
    return verbsById[slots[index].verb].params.filter(function (p) { return p.name === name; })[0];
  }

  function firstEmpty(index) {
    var item = slots[index];
    if (!item || !item.verb) return null;
    var ps = verbsById[item.verb].params;
    for (var k = 0; k < ps.length; k++) if (!item.params[ps[k].name]) return ps[k].name;
    return null;
  }

  // 그림을 누르면 채워질 빈칸: 선택된 빈칸, 없으면 가장 최근의 빈칸
  function currentTarget() {
    if (activeSlot && slots[activeSlot.index] && slots[activeSlot.index].params[activeSlot.param] === '') return activeSlot;
    for (var i = slots.length - 1; i >= 0; i--) {
      var n = firstEmpty(i);
      if (n) return { index: i, param: n };
    }
    return null;
  }

  // vocab.rules: 대상 조합 제한. rules[verb][param] = { allow | deny }
  //   allow/deny가 배열이면 그 파라미터에 올 수 있는/없는 값 목록,
  //   객체면 첫 파라미터 값(예: 붓는 물건)별 목록. 목록이 없는 값은 제한 없음.
  function ruleAllows(item, param, id) {
    var rule = vocab.rules && vocab.rules[item.verb] && vocab.rules[item.verb][param.name];
    if (!rule) return true;
    var firstName = verbsById[item.verb].params[0].name;
    function pick(r) {
      if (!r) return null;
      if (Array.isArray(r)) return r;
      var key = item.params[firstName];
      return param.name !== firstName && key && Array.isArray(r[key]) ? r[key] : null;
    }
    var allow = pick(rule.allow), deny = pick(rule.deny);
    if (allow && allow.indexOf(id) === -1) return false;
    if (deny && deny.indexOf(id) !== -1) return false;
    return true;
  }

  function accepts(target, key) {
    if (!target) return false;
    var param = paramOf(target.index, target.param);
    var id = conceptIdFor(key, param);
    return id !== null && ruleAllows(slots[target.index], param, id);
  }

  function addVerbStep(verbId, at) {
    if (!editable() || isFull() || !verbsById[verbId]) return;
    clearPickNote();
    markFirstDrag();
    if (at === undefined && insertAfter !== null) {
      at = insertAfter + 1;
      insertAfter = at;   // 연속으로 넣으면 방금 넣은 카드 뒤에 이어서 들어간다
    }
    if (at === undefined || at > slots.length) at = slots.length;
    slots.splice(at, 0, newStep(verbId));
    metrics.cards_added++;
    activeSlot = { index: at, param: firstEmpty(at) };
    popIndex = at;
    render();
    revealStep(at);
    tutorialEvent('card:' + verbId);
  }

  // Scroll the plan list (only the list, never the page) so card i is fully visible above the action chips.
  function revealStep(i) {
    var tl = $('timeline'), row = tl.querySelectorAll('.step-row')[i];
    if (!row) return;
    var top = row.getBoundingClientRect().top - tl.getBoundingClientRect().top + tl.scrollTop;
    var bottom = top + row.offsetHeight;
    if (bottom > tl.scrollTop + tl.clientHeight) tl.scrollTop = bottom - tl.clientHeight + 8;
    else if (top < tl.scrollTop) tl.scrollTop = Math.max(0, top - 8);
  }

  function fillSlot(target, key, alias) {
    if (!editable() || !accepts(target, key)) return false;
    var item = slots[target.index];
    item.params[target.param] = conceptIdFor(key, paramOf(target.index, target.param));
    // alias = the word the participant picked (e.g. "water"); the stored id stays the real one (pot), so scoring is unchanged
    if (item.alias) delete item.alias[target.param];
    if (alias) { item.alias = item.alias || {}; item.alias[target.param] = alias; }
    clearPickNote();
    metrics.param_change_count++;
    tutorialEvent('pick:' + conceptKey(key));
    // 첫 대상이 바뀌어 기존 두 번째 대상이 규칙에 맞지 않게 되면 비운다
    verbsById[item.verb].params.forEach(function (p) {
      if (p.name !== target.param && item.params[p.name] && !ruleAllows(item, p, item.params[p.name])) item.params[p.name] = '';
    });
    var next = firstEmpty(target.index);
    activeSlot = next ? { index: target.index, param: next } : null;
    render();
    return true;
  }

  function fillFromTile(key) { fillSlot(currentTarget(), key); }

  // ---------- "Can't find it in the scene? Search by name" (pickInUnity mode) ----------
  // A small search box in the corner of the scene. It searches the WHOLE vocabulary (every item and place, plus synonyms in
  // vocab.aliases), the same in every variant and checkpoint, so it does not hint at the task. Results need 2+ letters and show
  // at most 6 (no full list). Picking a result stores the real id (auto-scored). Only when nothing matches: "+ Add '<text>'
  // as a new item" stores custom:<text> (scored as a mismatch, logged for manual coding).
  // An alias stores its real id (water -> pot); the card shows the word the participant picked ("Water").
  var SEARCH_MAX = 6, CUSTOM_MAX = 40;
  function aliasFor(key) { return (vocab.aliases && vocab.aliases[key]) || null; }
  function aliasFits(target, a) {
    if (!target) return false;
    if (a.verbs && a.verbs.indexOf(slots[target.index].verb) === -1) return false;
    return !a.param || a.param === target.param;
  }
  function isCustom(id) { return typeof id === 'string' && id.indexOf('custom:') === 0; }
  // what a filled blank shows: the alias word if one was used, the typed text for a custom item, else the normal label
  function shownLabel(item, paramName, val) {
    var k = item.alias && item.alias[paramName], a = k && aliasFor(k);
    if (a && val && conceptKey(a.id) === conceptKey(val)) return a.label;
    if (isCustom(val)) return val.slice(7);
    return labelFor(val);
  }
  // Clicking e.g. the sink on a Pour blank: a neutral pointer to the search (no answer in the text)
  function clickHint(key, target) {
    var aliases = vocab.aliases || {};
    for (var k in aliases) {
      var a = aliases[k];
      if ((a.hintWhenClicked || []).indexOf(key) !== -1 && aliasFits(target, a) && a.hint) return a.hint;
    }
    return null;
  }
  // still clickable in the kitchen (and still a valid id), just not offered in the name search
  var SEARCH_HIDDEN = ['counter', 'rice_cooker'];
  function searchEntries() {
    var out = boardItems().filter(function (o) { return SEARCH_HIDDEN.indexOf(o.id) === -1; }).map(function (o) { return { key: o.id, label: o.label, id: o.id, alias: null }; });
    Object.keys(vocab.aliases || {}).forEach(function (k) {
      var a = vocab.aliases[k];
      out.push({ key: k, label: a.label, id: a.id, alias: k });
    });
    return out;
  }
  // Physical availability (kitchen search pill only): things that only exist after a step made them are listed once that
  // step has happened (the robot's ACTUAL, already observed steps). The search inside a step (prediction) always lists
  // everything, so future objects can still be predicted and the list never hints at the plan.
  var PRODUCED_BY = { grounds: 'Turn on|grinder', coffee: 'Turn on|maker' };
  function existsNow(id) {
    var k = PRODUCED_BY[conceptKey(id)];
    return !k || doneShown.indexOf(k) !== -1;
  }
  function searchMatches(q) {
    q = q.trim().toLowerCase();
    if (q.length < 2) return [];
    var hits = searchEntries().filter(function (e) { return e.label.toLowerCase().indexOf(q) !== -1; });
    hits.sort(function (x, y) {
      var a = x.label.toLowerCase().indexOf(q) === 0 ? 0 : 1, b = y.label.toLowerCase().indexOf(q) === 0 ? 0 : 1;
      return a - b || (x.label.toLowerCase() < y.label.toLowerCase() ? -1 : 1);
    });
    return hits.slice(0, SEARCH_MAX);
  }
  function entryFits(target, e) {
    if (!target) return false;
    var a = e.alias && aliasFor(e.alias);
    return a ? aliasFits(target, a) && accepts(target, a.id) : accepts(target, e.id);
  }
  function cleanCustom(text) { return String(text).replace(/\s+/g, ' ').trim().slice(0, CUSTOM_MAX); }

  var find = { open: false, hi: 0, logTimer: null };
  function findLog(type, data) { if (studyLog) studyLog.record(type, data); }
  function closeFind() {
    var box = $('find-box');
    find.open = false;
    if (!box) return;
    box.classList.remove('open');
    $('find-input').value = '';
    renderFindResults();
  }
  function openFind() {
    find.open = true; find.hi = 0;
    $('find-box').classList.add('open');
    renderFindResults();
    $('find-input').focus();
    findLog('item_search_open', { target: currentTarget() });
  }
  function pickFind(e, query) {
    var target = currentTarget();
    var data = { id: e ? e.id : null, query: query, source: 'search', alias: e && e.alias ? e.alias : null, custom: !e };
    findLog('item_pick_attempt', { id: data.id, editable: editable(), target: target, source: 'search', query: query });
    function done(result) { data.result = result; findLog('item_pick_result', data); }
    if (!editable() || confirmOpen) { done('not_editable'); return; }
    if (!target) { done('no_target'); pickNote('Choose an action below first, then search.'); return; }
    if (e) {
      if (!entryFits(target, e) || !fillSlot(target, e.id, e.alias)) {
        done('incompatible_item');
        pickNote(e.label + ' does not fit step ' + (target.index + 1) + ' (' + verbsById[slots[target.index].verb].label + ').');
        return;
      }
    } else {
      var text = cleanCustom(query);
      if (text.length < 2) { done('too_short'); return; }
      data.id = 'custom:' + text;
      fillCustom(target, text);
    }
    done('accepted');
    markFirstDrag();
    closeFind();
  }
  // A participant-typed item: stored as custom:<text> (no vocabulary check; it never matches the truth automatically)
  function fillCustom(target, text) {
    var item = slots[target.index];
    item.params[target.param] = 'custom:' + text;
    if (item.alias) delete item.alias[target.param];
    clearPickNote();
    metrics.param_change_count++;
    metrics.custom_item_count = (metrics.custom_item_count || 0) + 1;
    var next = firstEmpty(target.index);
    activeSlot = next ? { index: target.index, param: next } : null;
    render();
  }
  function renderFindResults() {
    var list = $('find-results');
    if (!list) return;
    var q = $('find-input').value, target = currentTarget();
    list.textContent = '';
    if (!find.open) return;
    var hits = q.trim().length >= 2 ? searchMatches(q).filter(function (e) { return existsNow(e.id); }) : [];
    var note = document.createElement('li');
    note.className = 'find-note';
    if (!target) note.textContent = 'First choose an action below.';
    else if (q.trim().length < 2) note.textContent = 'Type at least 2 letters.';
    if (note.textContent) list.appendChild(note);
    var enabled = [];
    hits.forEach(function (e) {
      var li = document.createElement('li');
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'find-hit';
      b.dataset.key = e.key;
      b.textContent = e.label;
      b.disabled = !editable() || !entryFits(target, e);
      if (!b.disabled) enabled.push(b);
      b.addEventListener('mousedown', function (ev) { ev.preventDefault(); });   // keep the input focused
      b.addEventListener('click', function () { pickFind(e, q); });
      li.appendChild(b);
      list.appendChild(li);
    });
    if (target && q.trim().length >= 2 && !hits.length) {
      var li2 = document.createElement('li');
      var add = document.createElement('button');
      add.type = 'button';
      add.className = 'find-hit find-add';
      add.textContent = '+ Add "' + cleanCustom(q) + '" as a new item';
      add.disabled = !editable();
      if (!add.disabled) enabled.push(add);
      add.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
      add.addEventListener('click', function () { pickFind(null, q); });
      li2.appendChild(add);
      list.appendChild(li2);
    }
    if (find.hi >= enabled.length) find.hi = 0;
    enabled.forEach(function (b, i) { b.classList.toggle('hi', i === find.hi); });
  }
  function renderOffScene(target) {
    var box = $('find-box');
    if (!box) {
      box = document.createElement('div');
      box.id = 'find-box';
      box.innerHTML = '<button type="button" id="find-open"></button>' +
        '<div class="find-panel"><ul id="find-results" role="listbox"></ul>' +
        '<div class="find-row"><input id="find-input" type="text" autocomplete="off" spellcheck="false" maxlength="40" aria-label="Search by name">' +
        '<button type="button" id="find-close" aria-label="Close">&times;</button></div></div>';
      box.querySelector('#find-open').textContent = 'Search by name';
      box.querySelector('#find-input').placeholder = 'Objects in the kitchen now…';
      box.querySelector('#find-open').addEventListener('click', openFind);
      box.querySelector('#find-close').addEventListener('click', closeFind);
      var input = box.querySelector('#find-input');
      input.addEventListener('input', function () {
        find.hi = 0;
        renderFindResults();
        clearTimeout(find.logTimer);
        var q = input.value;
        find.logTimer = setTimeout(function () {   // what people search for (incl. zero-hit words): to grow the vocabulary
          if (q.trim().length >= 2) findLog('item_search', { query: q.trim(), results: searchMatches(q).length });
        }, 700);
      });
      input.addEventListener('keydown', function (e) {
        var btns = Array.prototype.filter.call($('find-results').querySelectorAll('.find-hit'), function (b) { return !b.disabled; });
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (btns.length) { find.hi = (find.hi + (e.key === 'ArrowDown' ? 1 : btns.length - 1)) % btns.length; renderFindResults(); }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (btns[find.hi]) btns[find.hi].click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeFind();
        }
      });
    }
    if (box.parentNode !== $('unity-area')) $('unity-area').appendChild(box);   // floats over the bottom-right corner of the scene
    box.hidden = true;   // removed at the researcher's request (2026-11-30): every blank has its own search box
    box.classList.toggle('open', find.open);
    $('find-open').disabled = !editable();
    if (!editable() && find.open) closeFind();
    renderFindResults();
  }

  function buildSlotButton(index, param) {
    var item = slots[index];
    var val = item.params[param.name];
    var t = currentTarget();
    var target = { index: index, param: param.name };
    var isActive = !!(activeSlot && activeSlot.index === index && activeSlot.param === param.name && !val);
    var control = document.createElement('div');
    control.className = 'slot-control';
    var controlInput;
    if (isActive) {
      // Replace the placeholder itself with the search field.
      controlInput = document.createElement('input');
      controlInput.type = 'search';
      controlInput.className = 'slot-btn slot-inline-search active';
      controlInput.placeholder = 'Search by name\u2026';
      controlInput.setAttribute('aria-label', 'Search ' + param.label + ' by name');
      controlInput.autocomplete = 'off';
    } else {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'slot-btn' + (val ? '' : ' empty') + (t && t.index === index && t.param === param.name ? ' active' : '');
      btn.dataset.param = param.name;
      if (val) {
        var nm = document.createElement('span');
        nm.textContent = shownLabel(item, param.name, val);
        btn.appendChild(nm);
        btn.title = 'Click to change';
      } else btn.textContent = param.hint || ('Which ' + param.label + '?');
      btn.addEventListener('click', function () {
        if (!editable()) return;
        if (item.params[param.name]) { item.params[param.name] = ''; metrics.param_change_count++; }
        activeSlot = target;
        render();
        var field = document.querySelector('.slot-inline-search');
        if (field) { field.focus(); field.dispatchEvent(new Event('focus')); }
      });
      btn.addEventListener('dragover', function (e) { e.preventDefault(); });
      btn.addEventListener('drop', function (e) {
      var data = readDrag(e);
      if (!data || data.from !== 'tile') return;
      e.preventDefault();
      e.stopPropagation();
      fillSlot(target, data.id);
      });
      controlInput = btn;
    }
    control.appendChild(controlInput);
    if (isActive) {
      var results = document.createElement('div');
      results.className = 'slot-search-results slot-search-portal';
      results.setAttribute('role', 'listbox');
      function updateSearch() {
        results.textContent = '';
        var query = controlInput.value.trim();
        results.hidden = !query;
        $('plan-box').classList.toggle('slot-search-open', !!query);
        if (!query) return;
        var entries = searchEntries().filter(function (entry) { return entryFits(target, entry); });
        entries = entries.filter(function (entry) { return entry.label.toLowerCase().indexOf(query.toLowerCase()) !== -1; });
        entries.sort(function (a, b) { return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }); });
        entries.slice(0, SEARCH_MAX).forEach(function (entry) {
          var option = document.createElement('button');
          option.type = 'button';
          option.setAttribute('role', 'option');
          option.textContent = entry.label;
          option.addEventListener('mousedown', function (event) { event.preventDefault(); });
          option.addEventListener('click', function () { fillSlot(target, entry.id, entry.alias); });
          results.appendChild(option);
        });
        if (!entries.length) {
          var custom = document.createElement('button');
          custom.type = 'button';
          custom.textContent = 'Use “' + cleanCustom(query) + '”';
          custom.addEventListener('mousedown', function (event) { event.preventDefault(); });
          custom.addEventListener('click', function () { fillCustom(target, query); });
          results.appendChild(custom);
        }
        positionSlotSearch(results, controlInput);
      }
      controlInput.addEventListener('input', updateSearch);
      controlInput.addEventListener('focus', updateSearch);
      controlInput.addEventListener('click', function (event) { event.stopPropagation(); });
      controlInput.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') { event.preventDefault(); activeSlot = null; render(); }
      });
      document.body.appendChild(results);
      results._slotAnchor = controlInput;
      updateSearch();
    }
    return control;
  }

  function positionSlotSearch(search, anchor) {
    var rect = anchor.getBoundingClientRect();
    var width = Math.min(Math.max(220, rect.width), window.innerWidth - 16);
    var left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    search.style.width = width + 'px';
    search.style.left = left + 'px';
    // Keep the input and results inside the viewport, opening upward near the bottom.
    var estimatedHeight = Math.min(220, search.scrollHeight || 220);
    var top = rect.bottom + 6;
    if (top + estimatedHeight > window.innerHeight - 8 && rect.top > estimatedHeight) {
      top = rect.top - estimatedHeight - 6;
    }
    search.style.top = Math.max(8, Math.min(top, window.innerHeight - 120)) + 'px';
  }

  // 카드 한 장: 머리줄(번호 · 동작 · ×) + 대상 칸들 (한 줄에 하나씩, 두 번째 칸 앞에는 연결어)
  function buildStepRow(index) {
    var item = slots[index];
    var verb = verbsById[item.verb];
    var row = document.createElement('div');
    row.className = 'step-row' + (isItemComplete(item) ? '' : ' needs-action');
    var head = document.createElement('div');
    head.className = 'step-head';
    var grip = document.createElement('span');
    grip.className = 'step-grip';   // drag handle (the whole card stays draggable)
    grip.setAttribute('aria-hidden', 'true');
    grip.title = 'Drag to move';
    head.appendChild(grip);
    var num = document.createElement('span');
    num.className = 'step-num';
    num.textContent = String(index + 1);   // 전체 계획에서의 단계 번호
    head.appendChild(num);
    var v = document.createElement('span');
    v.className = 'step-verb';
    v.dataset.verb = verb.id;   // same color as the action chip and the "done so far" tag
    v.textContent = verb.label;
    head.appendChild(v);
    // Up/Down: the simple alternative to dragging (disabled at the ends)
    var moves = document.createElement('span');
    moves.className = 'step-move';
    [['move-up', '↑', 'Move step up', index - 1, index === 0],
     ['move-down', '↓', 'Move step down', index + 2, index === slots.length - 1]].forEach(function (m) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'move-btn ' + m[0];
      b.textContent = m[1];
      b.setAttribute('aria-label', m[2]);
      b.title = m[2];
      b.disabled = m[4];
      b.addEventListener('click', function () { closePicker(); moveCard(index, m[3]); });
      moves.appendChild(b);
    });
    head.appendChild(moves);
    var rm = makeRemoveBtn(index);
    rm.classList.add('step-remove');
    rm.setAttribute('aria-label', 'Remove step');
    head.appendChild(rm);
    row.appendChild(head);
    var fields = document.createElement('div');
    fields.className = 'step-fields';
    verb.params.forEach(function (p, k) {
      if (k > 0) {
        var link = document.createElement('span');
        link.className = 'step-link';
        link.textContent = p.name === 'target' ? 'into' : p.name === 'location' ? 'at' : '';
        fields.appendChild(link);
      }
      fields.appendChild(buildSlotButton(index, p));
    });
    row.appendChild(fields);
    return row;
  }


  function buildBoardCard(g, gi) {
    var card = document.createElement('div');
    card.className = 'card slot-card board-card' + (popIndex === g.start ? ' pop' : '') + (insertAfter === g.start ? ' insert-after' : '');
    attachDrag(card, g.start);
    card.appendChild(buildStepRow(g.start));
    return card;
  }

  function renderBoardGrid() {
    var counts = {};
    slots.forEach(function (item) {
      Object.keys(item.params).forEach(function (k) {
        var v = item.params[k];
        if (v) counts[conceptKey(v)] = (counts[conceptKey(v)] || 0) + 1;
      });
    });
    var target = currentTarget();
    var inUnity = pickInUnity();
    var where = inUnity ? 'click an object in the kitchen or search by name' : 'tap a picture';
    if ($('places-prompt').classList.contains('pick-warn')) { /* 잠깐 경고를 보여 주는 중 */ }
    else $('places-prompt').textContent = !slots.length
      ? 'First choose an action below, then ' + where + ' to fill it in.'
      : target
        ? 'Step ' + (target.index + 1) + ' (' + verbsById[slots[target.index].verb].label + '): which ' + paramOf(target.index, target.param).label + '? ' +
          (inUnity ? 'Click an object in the kitchen or search by name. Some objects may become available later in the robot\u2019s task. You can still select them when predicting future actions.'
                   : 'Tap a picture, drag it onto a blank, or search by name.')
        : insertAfter !== null
          ? 'The next action will be added after step ' + (insertAfter + 1) + '. Click + again to add at the end.'
          : false
            ? 'You can delete your plan (\u00d7) and rebuild it. Drag cards or use the arrows to change the order.'
            : 'Drag cards or use the arrows to change the order.';
    var grid = $('places-grid');
    grid.textContent = '';
    grid.hidden = inUnity;   // Unity에서 고르면 그림 타일은 숨긴다
    document.querySelectorAll('#verb-bar .verb-chip').forEach(function (c) { c.disabled = !editable() || isFull(); });
    renderOffScene(target);
    if (inUnity) return;
    boardItems().forEach(function (opt) {
      var btn = buildTile(opt, !!counts[opt.id]);
      btn.classList.add('board-tile');
      var ok = accepts(target, opt.id);
      btn.disabled = !editable() || !ok;
      if (counts[opt.id]) {
        var badge = document.createElement('span');
        badge.className = 'place-badge';
        badge.textContent = String(counts[opt.id]);
        btn.appendChild(badge);
      }
      btn.addEventListener('click', function () { fillFromTile(opt.id); });
      btn.draggable = editable();
      btn.addEventListener('dragstart', function (e) {
        if (!editable()) { e.preventDefault(); return; }
        e.dataTransfer.effectAllowed = 'copy';
        e.dataTransfer.setData('text/plain', JSON.stringify({ from: 'tile', id: opt.id }));
        dragKind = 'tile';
      });
      grid.appendChild(btn);
    });
  }

  function renderVerbBar() {
    var bar = document.createElement('div');
    bar.id = 'verb-bar';
    var cap = document.createElement('span');
    cap.className = 'verb-bar-label';
    cap.textContent = '+ Add step:';
    bar.appendChild(cap);
    vocab.verbs.forEach(function (v) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'verb-chip';
      b.dataset.verb = v.id;
      b.textContent = v.label;
      b.draggable = true;
      b.addEventListener('click', function () { addVerbStep(v.id); });
      b.addEventListener('dragstart', function (e) {
        if (!editable()) { e.preventDefault(); return; }
        e.dataTransfer.effectAllowed = 'copy';
        e.dataTransfer.setData('text/plain', JSON.stringify({ from: 'verb', id: v.id }));
        dragKind = 'verb';
      });
      bar.appendChild(b);
    });
    // The chips sit at the top of the plan box, above the card list, and never move (new cards are added at the end of the list).
    // #plan-box = dashed box: note + callout + chips + the card list (#timeline, scrolls).
    var box = document.createElement('div');
    box.id = 'plan-box';
    $('timeline-area').insertBefore(box, $('timeline'));
    var planNote = document.createElement('p');
    planNote.className = 'section-note';
    planNote.id = 'plan-note';
    planNote.textContent = 'Your guesses about the robot\u2019s future actions (they do not control the robot).';
    box.appendChild(planNote);
    box.appendChild(allActionsCallout(true));
    box.appendChild(bar);
    box.appendChild($('timeline'));
  }

  // ---------- 화면: places 모드 (이미지 타일 그리드) ----------

  function placeParam() { return verbsById.move_to.params[0]; }

  function addPlace(id) {
    if (!editable() || isFull()) return;
    markFirstDrag();
    metrics.param_change_count++;   // 타일을 고른 횟수
    slots.push({ verb: 'move_to', params: { location: id } });
    metrics.cards_added++;
    render();
    scrollTimelineToEnd();
  }

  function renderPlacesGrid() {
    var counts = {};
    slots.forEach(function (item) {
      var id = item.params.location;
      counts[id] = (counts[id] || 0) + 1;
    });
    var grid = $('places-grid');
    grid.textContent = '';
    optionsFor(placeParam()).forEach(function (opt) {
      var btn = buildTile(opt, !!counts[opt.id]);
      btn.classList.add('place-tile');
      btn.disabled = !editable() || isFull();
      if (counts[opt.id]) {
        var badge = document.createElement('span');
        badge.className = 'place-badge';
        badge.textContent = String(counts[opt.id]);
        btn.appendChild(badge);
      }
      btn.addEventListener('click', function () { addPlace(opt.id); });
      grid.appendChild(btn);
    });
  }

  // ---------- 화면: 타임라인 ----------

  // 카드 수 / 미완성 카드 수 표시와 미완성 카드(.incomplete) 표시 갱신
  function updateStatus() {
    var incomplete = 0;
    document.querySelectorAll('#timeline .slot:not(.empty)').forEach(function (el) {
      var start = Number(el.dataset.slot), len = Number(el.dataset.len || 1), left = 0;
      for (var k = start; k < start + len; k++) if (!isItemComplete(slots[k])) left++;
      el.classList.toggle('incomplete', left > 0);
      incomplete += left;
    });
    var unit = inputMode === 'board' ? ' step' : ' card';
    var note = isFinite(maxSteps)
      ? slots.length + ' / ' + maxSteps + (isFull() ? ' - limit reached' : '')
      : slots.length + unit + (slots.length === 1 ? '' : 's');
    var miss = missingFields();
    if (miss.length) note += ' \u00b7 step ' + (miss[0].index + 1) + ': ' + miss[0].param + ' missing';
    $('limit-note').textContent = note;
  }

  // "Step 4 (Grab): object missing" for every card with an empty field (in order)
  function missingFields() {
    var out = [];
    slots.forEach(function (item, i) {
      var v = verbsById[item.verb];
      if (!v) return;
      v.params.forEach(function (p) { if (!item.params[p.name]) out.push({ index: i, verb: v.label, param: p.label }); });
    });
    return out;
  }
  function missingText(m) { return 'Step ' + (m.index + 1) + ' (' + m.verb + '): choose the ' + m.param; }
  function updateSubmitNote() {
    var note = $('submit-why');
    if (!note) return;
    var miss = missingFields(), text = '';
    if (editable()) {
      if (!slots.length) text = canRestorePrevious() ? 'Your prediction is empty. Press Restore Previous Prediction to bring back your last prediction, then update it.' : 'Add at least one action to submit.';
      else if (miss.length) text = 'Please fill in every blank before submitting. ' + missingText(miss[0]) + (miss.length > 1 ? ' (and ' + (miss.length - 1) + ' more)' : '') + '.';
      else text = 'Your prediction has ' + slots.length + (slots.length === 1 ? ' action' : ' actions') + '. A short prediction is fine.';
    }
    note.textContent = text;
    note.classList.toggle('warn', !!miss.length && editable());
    document.querySelectorAll('#timeline .step-row').forEach(function (row, i) {
      row.classList.toggle('missing', editable() && miss.some(function (m) { return m.index === i; }));
    });
  }

  function isItemComplete(item) {
    return !!item.verb && verbsById[item.verb].params.every(function (p) { return item.params[p.name]; });
  }

  // 새 카드가 보이도록 타임라인 맨 아래로 (타임라인이 스크롤될 때만 의미가 있다)
  function scrollTimelineToEnd() {
    var tl = $('timeline');
    tl.scrollTop = tl.scrollHeight;
  }

  function render() {
    document.querySelectorAll('.slot-search-portal').forEach(function (menu) { menu.remove(); });
    var planBox = $('plan-box');
    if (planBox) planBox.classList.remove('slot-search-open');
    if (studyLog) studyLog.plan(buildResponse());
    recordHistory();
    var tl = $('timeline');
    var scrollTop = tl.scrollTop, scrollLeft = tl.scrollLeft;
    tl.innerHTML = '';
    if (inputMode === 'board') renderBoardTimeline(tl);
    else slots.forEach(function (item, i) {
      var slot = document.createElement('div');
      slot.className = 'slot';
      slot.dataset.slot = i;
      slot.appendChild(buildSlotCard(i));

      slot.addEventListener('dragover', function (e) {
        e.preventDefault();
        slot.classList.add('over');
      });
      slot.addEventListener('dragleave', function () { slot.classList.remove('over'); });
      slot.addEventListener('drop', function (e) { onDrop(i, e); });
      tl.appendChild(slot);
    });
    if (!slots.length && inputMode !== 'board') {
      var hint = document.createElement('div');
      hint.className = 'timeline-hint';
      hint.textContent = inputMode === 'places'
        ? 'Click the places below, in the order the robot will visit them'
        : inputMode === 'tiles'
          ? 'Click an action in the Toolbox to add it here'
          : 'Click a Toolbox card or drag it here';
      tl.appendChild(hint);
    }
    tl.scrollTop = scrollTop;
    tl.scrollLeft = scrollLeft;
    updateStatus();
    document.querySelectorAll('#toolbox-cards .card').forEach(function (c) {
      c.classList.toggle('disabled', !editable() || isFull());
    });
    if (inputMode === 'places') renderPlacesGrid();
    else if (inputMode === 'board') renderBoardGrid();
    popIndex = -1;
    updateSubmit();
    updateHistoryButtons();
    if (coach) coach.paint();
    updateGuide();
    // Position portal menus only after their anchor buttons have entered layout.
    document.querySelectorAll('.slot-search-portal').forEach(function (menu) {
      if (menu._slotAnchor && menu._slotAnchor.isConnected) positionSlotSearch(menu, menu._slotAnchor);
    });
  }

  function buildGhost(i) {
    var ghost = document.createElement('div');
    ghost.className = 'slot empty';
    var inner = document.createElement('div');
    inner.className = 'ghost';
    // A quiet text hint, not a button: it only marks the end of the plan (drop target for "move to the end").
    // Clicking it is not a dead end: it briefly highlights the action chips where steps are added.
    if (i === 0) {
      ghost.classList.add('start');
      inner.textContent = 'Choose an action below to start your plan';
    } else {
      // The chips are right below, so the end marker has no text: it is only a thin drop target (move to the end).
      inner.textContent = isFull() ? 'Step limit reached' : '';
      if (!isFull()) ghost.classList.add('end');
    }
    ghost.appendChild(inner);
    ghost.addEventListener('click', pulseVerbBar);
    ghost.addEventListener('dragover', function (e) {
      if (inputMode === 'board' && dragKind !== 'tile') return;   // board: the list marks the nearest gap
      e.preventDefault();
      clearDropMarks();
      ghost.classList.add(dragKind === 'tile' ? 'over' : 'drop-before');
    });
    ghost.addEventListener('dragleave', function (e) {
      if (e.relatedTarget && ghost.contains(e.relatedTarget)) return;
      ghost.classList.remove('over', 'drop-before');
    });
    ghost.addEventListener('drop', function (e) {
      if (inputMode === 'board' && dragKind !== 'tile') return;
      e.preventDefault();
      e.stopPropagation();
      clearDropMarks();
      dragKind = null;
      var data = readDrag(e);
      if (!editable() || !data) return;
      if (data.from === 'slot') moveCard(data.index, slots.length);
      else if (data.from === 'verb') addVerbStep(data.id, slots.length);
      else if (data.from === 'tile') fillFromTile(data.id);
    });
    return ghost;
  }

  var pulseTimer = null;
  function pulseVerbBar() {
    var bar = $('verb-bar');
    if (!bar || !editable()) return;
    bar.classList.remove('pulse');
    void bar.offsetWidth;   // restart the animation on repeated clicks
    bar.classList.add('pulse');
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(function () { bar.classList.remove('pulse'); }, 1200);
  }

  function isComplete() {
    return slots.length > 0 && slots.every(isItemComplete);
  }

  function updateSubmit() {
    // An empty prediction cannot be submitted: Submit stays clickable and opens a dialog that says what to do (openConfirm).
    $('submit-btn').disabled = !editable() || missingFields().length > 0 || (plantPractice && !isComplete()) || (tutorialMode && config.requireComplete && !isComplete());
    updateSubmitNote();
    $('clear-prediction').disabled = !editable() || !slots.length;
    $('restore-previous').disabled = !editable();
  }

  // ---------- 초기화 ----------

  function countClick() {
    if (editable()) metrics.click_count++;
  }

  Promise.all([
    fetch('config/vocab.json', { cache: 'no-cache' }).then(function (r) { return r.json(); }),
    fetch('config/config.json', { cache: 'no-cache' }).then(function (r) { return r.json(); }),
    tutorialMode ? fetch('config/tutorial.json', { cache: 'no-cache' }).then(function (r) { return r.json(); }) : Promise.resolve(null)
  ]).then(function (res) {
    vocab = res[0];
    if (plantPractice) {
      vocab.pools = PRACTICE_POOLS;
      vocab.labels = PRACTICE_ITEMS;
      vocab.aliases = {}; vocab.images = {}; vocab.rules = {};
    }
    tutorialCfg = res[2];
    if (tutorialCfg) applyVocabOverlay(vocab, tutorialCfg.vocabOverlay || {});
    allVerbs = vocab.verbs.slice();
    vocab.verbs = vocab.verbs.filter(function (v) { return v.enabled !== false; });   // "enabled": false 인 동사는 숨긴다
    config = res[1];
    if (config.requireComplete === undefined) config.requireComplete = true;
    if (!Array.isArray(config.allowedOrigins)) config.allowedOrigins = [];
    vocab.verbs.forEach(function (v) { verbsById[v.id] = v; });
    entities = vocab.pools;

    var q = new URLSearchParams(location.search);
    var mode = q.get('mode') || config.inputMode;
    inputMode = MODES.indexOf(mode) !== -1 ? mode : 'tiles';
    $('panel').classList.add('mode-' + inputMode);
    if (inputMode === 'board') {
      $('timeline-title').textContent = 'Your Prediction \u2014 Future Actions';
      renderVerbBar();
      $('places').hidden = false;
    }
    if (inputMode === 'places') {
      if (!verbsById.move_to) throw new Error('places mode needs the move_to verb in vocab.json');
      $('timeline-title').textContent = 'Predicted Route';
      $('places-prompt').textContent = 'Where will the robot go? Click the places in the order the robot will visit them, then press Submit.';
      $('places').hidden = false;
    }

    $('help-btn').hidden = false;
    $('submit-btn').addEventListener('click', openConfirm);
    $('practice-pop-ok').addEventListener('click', closePracticeMessage);
    $('practice-pop-skip').addEventListener('click', skipTutorialPractice);
    function replacePrediction(cards, counter) {
      if (!editable()) return;
      if (counter === 'clear_all_count') metrics.delete_count += slots.length;
      slots = JSON.parse(JSON.stringify(cards));
      metrics[counter]++;
      activeSlot = null;
      closePicker();
      closeClearPop();
      if (studyLog) studyLog.record(counter, { cards: buildResponse() });
      render();
    }
    $('restore-previous').addEventListener('click', function () {
      replacePrediction(metrics.previous_prediction || [], 'restore_previous_count');
    });
    $('clear-prediction').addEventListener('click', function () {
      if (!editable() || !slots.length) return;
      $('clear-pop').hidden = false;
      $('panel').inert = true;
      updateSceneInteractive();
      $('clear-cancel').focus();
    });
    $('clear-yes').addEventListener('click', function () { replacePrediction([], 'clear_all_count'); });
    $('clear-cancel').addEventListener('click', closeClearPop);
    $('clear-x').addEventListener('click', closeClearPop);
    $('clear-pop').addEventListener('keydown', function (e) { if (e.key === 'Escape') closeClearPop(); });
    $('help-btn').addEventListener('click', openHelp);
    $('help-x').addEventListener('click', closeHelp);
    $('help-backdrop').addEventListener('click', closeHelp);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('help-pop').hidden) closeHelp(); });
    $('confirm-yes').addEventListener('click', confirmSubmit);
    $('confirm-restore').addEventListener('click', function () {
      closeConfirm(false);
      replacePrediction(metrics.previous_prediction || [], 'restore_previous_count');
      if (studyLog) studyLog.record('submit_empty_restore', {});
    });
    $('confirm-back').addEventListener('click', function () { closeConfirm(true); });
    $('undo-btn').addEventListener('click', undo);
    $('redo-btn').addEventListener('click', redo);
    $('picker-cancel').addEventListener('click', closePicker);
    document.addEventListener('keydown', function (e) {
      if (confirmOpen) {
        if (e.key === 'Escape') { e.preventDefault(); closeConfirm(true); }
        else if (e.key === 'Tab') {   // keep focus inside the dialog
          var a = $('confirm-back'), b = !$('confirm-yes').hidden ? $('confirm-yes') : !$('confirm-restore').hidden ? $('confirm-restore') : a;
          e.preventDefault();
          (document.activeElement === a ? b : a).focus();
        }
        return;
      }
      if (e.key === 'Escape' && picker) closePicker();
      var k = String(e.key).toLowerCase();
      if (e.target && e.target.id === 'find-input') return;   // typing in the search box: no plan undo/redo
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === 'z' || k === 'y')) {
        e.preventDefault();
        if (k === 'y' || e.shiftKey) redo(); else undo();
      }
    });
    document.addEventListener('dragend', function () { dragKind = null; clearDropMarks(); });
    // 캡처 단계에서 세므로 Submit 클릭도 포함된다
    $('toolbox').addEventListener('click', countClick, true);
    $('timeline-area').addEventListener('click', countClick, true);
    var tl = $('timeline');
    tl.addEventListener('dragover', function (e) { e.preventDefault(); boardDragOver(e); });
    tl.addEventListener('dragleave', function (e) { if (e.relatedTarget && !tl.contains(e.relatedTarget)) { clearDropMarks(); dropGap = null; } });
    $('status-bar').addEventListener('click', reopenInstruction);
    tl.addEventListener('drop', onDropTimeline);
    renderToolbox();

    var pid = q.get('pid'), drones = q.get('drones'), variant = q.get('variant');
    if (plantPractice) openPlantRoom();
    else if (config.unityUrl && pid && drones !== null && variant) {
      setupUnity(q);
      if (inputMode === 'board') render();   // Unity가 연결됐으니 대기 화면에서도 그림 타일을 숨긴다 (Unity에서 고르는 방식)
    } else if (config.devMode && q.has('n')) {
      // 개발 모드에서만: 체크포인트 없이 ?n=3 으로 바로 시작
      startTrial(getN(), false);
      render();
      $('panel').hidden = false;
    }
    if (!plantPractice) studyLog = window.createStudyLog(sendToParent, function () {
      return {trial_id: unity ? unity.pid : trial.trial_id, checkpoint_id: unity && unity.cp ? 'cp' + unity.cp.index : trial.checkpoint_id,
        qualtrics_response_id: new URLSearchParams(location.search).get('response_id') || ''};
    });
    window.studyLog = studyLog; // researcher-only console export: studyLog.download()
    if (tutorialMode && tutorialCfg && !coach) coach = createCoach(tutorialCfg);
    if (studyLog && metrics && !submitted) studyLog.begin(buildResponse());
    ready = true;
    pendingMessages.splice(0).forEach(routeMessage);
    // 시작 조건(Unity 파라미터 또는 부모의 checkpoint)을 못 받으면 빈 화면 대신 안내를 보여 준다
    setTimeout(function () { if ($('panel').hidden) $('idle-note').hidden = false; }, 1500);
  });
  // ---------- Tutorial coach (UI practice, ?tutorial=1) ----------
  // One instruction at a time (config/tutorial.json "steps"). A step is done when all its "needs" events have happened since it was
  // shown (any order; repeats count separately, e.g. two "move"). Events come from the existing actions (tutorialEvent calls).
  // Submit is only possible at a step that needs "submit". "Show me" appears after hintAfterMs without progress.
  function tutorialEvent(name) {
    if (plantPractice && Object.prototype.hasOwnProperty.call(practiceSkills, name)) practiceSkills[name] = true;
    if (coach) coach.event(name);
  }

  // tutorial.json "vocabOverlay": adds pool entries and widens EXISTING rules only (never adds a restriction the study does not have)
  function applyVocabOverlay(v, ov) {
    Object.keys(ov.pools || {}).forEach(function (pool) {
      v.pools[pool] = v.pools[pool] || [];
      ov.pools[pool].forEach(function (id) { if (v.pools[pool].indexOf(id) === -1) v.pools[pool].push(id); });
    });
    Object.keys(ov.labels || {}).forEach(function (id) { v.labels = v.labels || {}; v.labels[id] = ov.labels[id]; });
    Object.keys(ov.rules || {}).forEach(function (verb) {
      Object.keys(ov.rules[verb]).forEach(function (param) {
        var base = v.rules && v.rules[verb] && v.rules[verb][param];
        if (!base || !base.allow) return;   // no allow-list in the study: nothing to widen
        var add = ov.rules[verb][param].allow;
        if (Array.isArray(base.allow) && Array.isArray(add)) add.forEach(function (id) { if (base.allow.indexOf(id) === -1) base.allow.push(id); });
        else if (!Array.isArray(base.allow) && add && !Array.isArray(add)) Object.keys(add).forEach(function (k) { base.allow[k] = add[k]; });
      });
    });
  }

  function createCoach(cfg) {
    var box = document.createElement('div');
    box.id = 'coach';
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    $('status-bar').parentNode.insertBefore(box, $('status-bar').nextSibling);
    document.body.classList.add('tutorial');
    var steps = cfg.steps || [], k = -1, need = [], shownAt = 0, lastProgress = 0, hintTimer = null, mode = 'intro';
    var hintMs = parseInt(new URLSearchParams(location.search).get('hint_ms'), 10) || cfg.hintAfterMs || 20000;
    var api = {};
    function cur() { return steps[k] || null; }
    function draw() {
      box.textContent = '';
      var head = document.createElement('div');
      head.className = 'coach-head';
      var text = document.createElement('p');
      text.className = 'coach-text';
      if (mode === 'step') {
        head.textContent = 'Practice · Step ' + (k + 1) + ' of ' + steps.length;
        text.textContent = cur().text;
      } else {
        head.textContent = 'Practice';
        text.textContent = mode === 'intro' ? cfg.intro : mode === 'waiting' ? cfg.waiting : cfg.done;
      }
      box.appendChild(head);
      box.appendChild(text);
      if (mode === 'step' && cur().hint) {
        var show = document.createElement('button');
        show.type = 'button';
        show.id = 'coach-show';
        show.textContent = 'Show me';
        show.hidden = true;
        var hint = document.createElement('p');
        hint.className = 'coach-hint';
        hint.hidden = true;
        hint.textContent = cur().hint;
        show.addEventListener('click', function () {
          hint.hidden = false; show.hidden = true;
          pulseTargets();
          if (studyLog) studyLog.record('tutorial_hint_used', { step: k + 1 });
        });
        box.appendChild(show);
        box.appendChild(hint);
      }
      box.dataset.step = mode === 'step' ? String(k + 1) : mode;
      api.paint();
    }
    function armHint() {
      clearTimeout(hintTimer);
      if (mode !== 'step' || !cur().hint) return;
      hintTimer = setTimeout(function () { var b = $('coach-show'); if (b && $('coach').dataset.step === String(k + 1)) b.hidden = false; }, hintMs);
    }
    function pulseTargets() {
      document.querySelectorAll('.coach-target').forEach(function (el) {
        el.classList.remove('coach-pulse'); void el.offsetWidth; el.classList.add('coach-pulse');
      });
    }
    function show(i) {
      k = i; mode = 'step';
      need = (cur().needs || []).slice();
      shownAt = lastProgress = performance.now();
      if (studyLog) studyLog.record('tutorial_step_shown', { step: k + 1 });
      draw();
      armHint();
    }
    function finishStep() {
      if (studyLog) studyLog.record('tutorial_step_done', { step: k + 1, ms: Math.round(performance.now() - shownAt) });
      var next = k + 1;
      if (next >= steps.length) { mode = 'waiting'; draw(); return; }
      if (steps[next].atCheckpoint && !api.checkpointSeen(steps[next].atCheckpoint)) { mode = 'waiting'; k = next - 1; draw(); return; }
      show(next);
    }
    var cpSeen = {};
    api.checkpointSeen = function (n) { return !!cpSeen[n]; };
    api.event = function (name) {
      var m = /^checkpoint:(\d+)$/.exec(name);
      if (m) {
        cpSeen[m[1]] = true;
        var nextIdx = mode === 'waiting' ? k + 1 : -1;
        if (mode === 'intro' && m[1] === '1') show(0);
        else if (nextIdx >= 0 && steps[nextIdx] && String(steps[nextIdx].atCheckpoint) === m[1]) show(nextIdx);
        return;
      }
      if (name === 'complete') { mode = 'done'; clearTimeout(hintTimer); draw(); return; }
      if (mode !== 'step') return;
      var i = need.indexOf(name);
      if (i === -1) return;
      need.splice(i, 1);
      lastProgress = performance.now();
      armHint();
      if (!need.length) finishStep();
    };
    api.allowSubmit = function () { return mode === 'step' && (cur().needs || []).indexOf('submit') !== -1 && need.length === 1 && need[0] === 'submit'; };
    api.nudge = function () {
      var t = box.querySelector('.coach-text');
      if (t) { t.classList.remove('coach-shake'); void t.offsetWidth; t.classList.add('coach-shake'); }
      pulseTargets();
      if (studyLog) studyLog.record('tutorial_submit_blocked', { step: mode === 'step' ? k + 1 : null });
    };
    api.paint = function () {
      document.querySelectorAll('.coach-target').forEach(function (el) { el.classList.remove('coach-target'); });
      if (mode !== 'step' || !cur().target) return;
      document.querySelectorAll(cur().target).forEach(function (el) { el.classList.add('coach-target'); });
    };
    draw();
    return api;
  }
})();
