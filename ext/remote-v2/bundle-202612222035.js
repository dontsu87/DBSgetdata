/**
 * DBSEXT 名前空間および設定定義
 * モジュール契約 §1, §2 に基づく基盤定義
 */
(function (global) {
  'use strict';

  global.DBSEXT = global.DBSEXT || {};
  var D = global.DBSEXT;

  D.VERSION = '202612222035';

  D.CONFIG = {
    PORTAL_ORIGIN: 'https://mg.docomo-cycle.jp',
    MAP_APP_URL:   'https://dbs-rebalance-support.pages.dev/',
    GUIDE_URL:     'https://dontsu87.github.io/DBSgetdata/ext/',
    ACCENT:        '#0b5cab',   // 拡張適用中を示す青
    ACCENT_DARK:   '#083f75',
    // マップアプリが知っている全エリア（コードと名前）
    KNOWN_AREAS: ['金沢', '福井', '小松', '敦賀', '上田千曲広域', '出雲・松江・境港'],
    KNOWN_AREA_CODES: ['FKI', 'KMT', 'KNZ', 'SNN', 'SPS', 'TRG'],
    // エリアコード → 日本語名（手動選択UI用）
    AREA_CODE_TO_NAME: { FKI: '福井', KMT: '小松', KNZ: '金沢', SNN: '上田千曲広域', SPS: '出雲・松江・境港', TRG: '敦賀' },
    NAME_TO_CODE: { '福井': 'FKI', '小松': 'KMT', '金沢': 'KNZ', '上田千曲広域': 'SNN', '出雲・松江・境港': 'SPS', '敦賀': 'TRG' },
    MARKER_ATTR: 'data-dbsext'   // 冪等ガードに使う body の属性
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT コアモジュール
 * ライフサイクル管理、冪等性制御、DOM変更監視、ログ出力を担当
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var observer = null;
  var contentCallbacks = [];
  var debounceTimer = null;
  // 自前のDOM操作中は監視を止めるための入れ子カウンタ
  var applying = 0;

  var RECONNECT_DELAYS = [50, 150, 400, 1000];
  var reconnectTimer = null;
  var reconnectIndex = 0;
  var isConnecting = false;
  var pageshowRegistered = false;
  var mainWorldDomListening = false;
  // MAIN world の DOM bridge は MutationObserver の通知を100ms後に発火するため、
  // USER_SCRIPT側で行並べ替えを行った直後の「次の1通知」だけを消費する。
  var mainWorldSuppressionUntil = 0;
  var mainWorldSuppressionPending = false;

  function getObserverTarget() {
    if (typeof document === 'undefined') return null;
    var target = document.documentElement || document.body;
    if (!target || target.nodeType !== 1) return null;
    if (target.ownerDocument && target.ownerDocument !== document) return null;
    return target;
  }

  function beginCoreReadiness() {
    if (D && D.netStatus && typeof D.netStatus.beginReadiness === 'function') {
      try { D.netStatus.beginReadiness('core-reapply'); } catch (e) {}
    }
  }

  function endCoreReadiness() {
    if (D && D.netStatus && typeof D.netStatus.endReadiness === 'function') {
      try { D.netStatus.endReadiness('core-reapply'); } catch (e) {}
    }
  }

  function invokeCallbacks() {
    try {
      for (var k = 0; k < contentCallbacks.length; k++) {
        try {
          contentCallbacks[k]();
        } catch (e) {
          D.core.log('onContentChange コールバックエラー: ' + (e && e.message ? e.message : e), true);
        }
      }
    } finally {
      endCoreReadiness();
    }
  }

  function scheduleCallbacksFromMainWorld() {
    if (applying > 0) return;
    if (mainWorldSuppressionPending) {
      if (Date.now() <= mainWorldSuppressionUntil) {
        mainWorldSuppressionPending = false;
        mainWorldSuppressionUntil = 0;
        return;
      }
      mainWorldSuppressionPending = false;
      mainWorldSuppressionUntil = 0;
    }
    beginCoreReadiness();
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      invokeCallbacks();
    }, 200);
  }

  function useMainWorldDomBridge() {
    return !!(D && D.platform && D.platform.isUserScript);
  }

  function connectMainWorldDomBridge() {
    if (mainWorldDomListening) return true;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return false;
    document.addEventListener('dbsext:main-dom-change', scheduleCallbacksFromMainWorld);
    mainWorldDomListening = true;
    return true;
  }

  function stopObserverState() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
      endCoreReadiness();
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (observer) {
      try { observer.disconnect(); } catch (e) {}
      observer = null;
    }
    mainWorldSuppressionPending = false;
    mainWorldSuppressionUntil = 0;
  }

  function tryConnect(isRecoveryAttempt) {
    // USER_SCRIPT world から直接 observe() すると、実DOMでも別レルムNode扱いで
    // TypeErrorになる環境がある。MAIN worldの監視イベントを正本にする。
    if (useMainWorldDomBridge()) {
      var bridgeConnected = connectMainWorldDomBridge();
      if (bridgeConnected && isRecoveryAttempt) {
        beginCoreReadiness();
        invokeCallbacks();
      }
      return bridgeConnected;
    }
    if (observer) return true;
    if (isConnecting) return false;
    if (reconnectTimer && !isRecoveryAttempt) return false;
    isConnecting = true;

    var target = getObserverTarget();
    var candidate = null;
    var success = false;

    if (target && typeof MutationObserver !== 'undefined') {
      try {
        candidate = new MutationObserver(function (mutations) {
          if (applying > 0) return;
          var hasExternalChange = false;
          for (var i = 0; i < mutations.length; i++) {
            if (!isOwnMutation(mutations[i])) {
              hasExternalChange = true;
              break;
            }
          }
          if (!hasExternalChange) return;

          beginCoreReadiness();

          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(function () {
            debounceTimer = null;
            invokeCallbacks();
          }, 200);
        });

        candidate.observe(target, { childList: true, subtree: true });
        observer = candidate;
        success = true;
      } catch (e) {
        if (candidate && typeof candidate.disconnect === 'function') {
          try { candidate.disconnect(); } catch (ex) {}
        }
        candidate = null;
        // **実機で確認された例外への防御。**
        // 「一覧から別タブで開く」で新しいタブを開いたとき、`observe()` が例外を投げることがある
        // （Chromeのプリレンダー/BFCache採用時、別レルムで作られた古いNode参照を渡してしまうと起きる既知の症状と推測）。
        // ここを素通しにすると、その1行の例外だけで拡張カードに「エラー」が付き、以後の再適用が全部止まる。
        // 失敗時は observer を確定させず、後から onContentChange が再び呼ばれれば取り直せるようにしておく。
        D.core.log('onContentChange の監視開始に失敗: ' + (e && e.message ? e.message : e), true);
      }
    } else {
      D.core.log('onContentChange の監視開始に失敗: ターゲット無効または MutationObserver 未サポート', true);
    }

    isConnecting = false;

    if (success) {
      reconnectIndex = 0;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (isRecoveryAttempt) {
        beginCoreReadiness();
        invokeCallbacks();
      }
      return true;
    }

    if (reconnectIndex < RECONNECT_DELAYS.length) {
      var delay = RECONNECT_DELAYS[reconnectIndex];
      reconnectIndex++;
      reconnectTimer = setTimeout(function () {
        reconnectTimer = null;
        tryConnect(true);
      }, delay);
    }
    return false;
  }

  function setupPageshowListener() {
    if (pageshowRegistered || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    pageshowRegistered = true;
    window.addEventListener('pageshow', function () {
      stopObserverState();
      reconnectIndex = 0;
      if (useMainWorldDomBridge()) {
        beginCoreReadiness();
        invokeCallbacks();
      } else {
        tryConnect(true);
      }
    });
  }

  // **`data-dbsext-*` 属性の分類表。新しい属性を足したら、必ずここに登録する。**
  //
  //   'own-root' … 拡張が作った**入れ物**。中に注釈の無い子孫（tbody/tr/td 等）を持つ。
  //                `closest()` の対象になる（＝子孫の変化も自分の仕業と判定できる）
  //   'own-leaf' … 拡張が作った要素だが、中に自前の子孫構造を持たない（印・入力欄など）
  //   'mark'     … **ポータルの既存要素**に付ける目印（中の変化は外部の変化）
  //
  // 分類を間違えると、
  // 「SPAで表が差し替わっても再適用されない」または「自己発火で無限ループ」になる。
  //
  // ここを区別せず「`data-dbsext-` で始まる属性があれば自前UI」と判定すると、
  // `.el-table`（`data-dbsext-tabled` / `data-dbsext-wrap` が付く）を対象にした
  // MutationRecord が全部「自分の仕業」になり、**SPAが表を差し替えても
  // table-tools が再適用されない**。過去に同じ性質の欠陥を1件出している
  // （`isDbsextNode` が祖先を遡り、body配下すべてを自前と誤判定していた）。
  //
  // 逆に **`own-root` の登録を忘れると**、その入れ物の中で自分が起こした変化が
  // 「外部の変化」と誤判定され、**キーを1文字打つたびに全モジュールの再適用が走る**。
  // 実際に `data-dbsext-vehicle-problems` でこれが起きていた（2026-08-10 実測で検出）。
  // 原因は、この表と `OWN_UI_SELECTOR` を**手で二重管理**していたこと。
  // そこで **`OWN_UI_SELECTOR` はこの表から生成する**（下）。もう片方だけ直すことはできない。
  var ATTR_KIND = {
    // --- 自前UIの入れ物（closest の対象） ---
    'data-dbsext-upsell': 'own-root',
    'data-dbsext-launcher': 'own-root',
    'data-dbsext-launcher-panel': 'own-root',
    'data-dbsext-net-status': 'own-root',
    'data-dbsext-loading-mask': 'own-root',
    'data-dbsext-ssr-mask': 'own-root',
    'data-dbsext-top-indicator': 'own-root',
    'data-dbsext-error-banner': 'own-root',
    'data-dbsext-navigation-loading': 'own-root',
    'data-dbsext-state-forms': 'own-root',
    'data-dbsext-table-columns': 'own-root',
    'data-dbsext-top-scrollbar': 'own-root',   // 見出しの上に置く横スクロールバー
    'data-dbsext-beacons-panel': 'own-root',
    // **ポータルの標準表を包む**入れ物。中身はポータルのDOMだが、
    // モーダル表示中はこちらが主導権を持つため own として扱う（従来からの挙動）。
    'data-dbsext-beacons-native-modal': 'own-root',
    'data-dbsext-beacons-link': 'own-root',
    'data-dbsext-beacons-table': 'own-root',
    'data-dbsext-beacons-status': 'own-root',
    'data-dbsext-vehicle-problems': 'own-root',
    'data-dbsext-vp-table': 'own-root',
    // 「オリジナルに戻す」トグルボタン。own-root にする理由: 自前UI一括非表示の際、
    // このボタン自身とその中身だけは closest() で除外して常に見えるようにする
    'data-dbsext-original-view': 'own-root',
    'data-dbsext-corporate-invoices-btn': 'own-root',
    'data-dbsext-corporate-invoices-modal': 'own-root',
    // ポート一括操作（契約§6の限定例外。AGENTS.md参照）
    'data-dbsext-port-bulk-panel': 'own-root',

    // --- 自前UIだが入れ物ではないもの ---
    'data-dbsext-skin': 'own-leaf',            // <style> 要素そのもの
    'data-dbsext-action-toggle': 'own-leaf',
    'data-dbsext-autofit-toggle': 'own-leaf',
    'data-dbsext-sort': 'own-leaf',
    'data-dbsext-filter': 'own-leaf',
    'data-dbsext-filter-min': 'own-leaf',      // 数値絞り込みの「以上」
    'data-dbsext-filter-max': 'own-leaf',      // 数値絞り込みの「以下」
    'data-dbsext-filter-select': 'own-leaf',   // 列挙値の絞り込み（プルダウン選択式）
    'data-dbsext-collapse-hint': 'own-leaf',
    'data-dbsext-top-scrollbar-inner': 'own-leaf',
    'data-dbsext-synced': 'own-leaf',          // 同期の登録済み印（自前要素に付く）
    'data-dbsext-beacons-area': 'own-leaf',
    'data-dbsext-beacons-link-a': 'own-leaf',
    'data-dbsext-beacons-btn': 'own-leaf',
    'data-dbsext-original-view-btn': 'own-leaf',
    'data-dbsext-port-bulk-table': 'own-leaf',

    // --- ポータル要素に付けた目印（自前UIではない） ---
    'data-dbsext-tabled': 'mark',      // table-tools が .el-table に付ける
    // sort 時に既存のポータル行へ一時付与する印。MAIN world の DOM bridge が
    // 拡張自身の appendChild をポータル変更として誤検知しないようにする。
    'data-dbsext-table-sort-row': 'mark',
    'data-dbsext-wrap': 'mark',        // table-wrap が .el-table に付ける
    'data-dbsext-vehicle-layout': 'mark', // table-wrap が車両情報の高さ調整に付ける
    'data-dbsext-orig-title': 'mark',  // table-tools が th に控える元の列名
    'data-dbsext-orig-width': 'mark',        // table-columns が col に控える元の幅
    'data-dbsext-orig-table-width': 'mark',  // table-columns が表に控える元の幅
    'data-dbsext-autofit-title': 'mark',     // table-columns が上限列に付けたtitleの印
    'data-dbsext-autofit-orig-title': 'mark', // table-columns が上限列に控える元のtitle
    'data-dbsext-autofit-ellipsis': 'mark',  // table-columns が上限列に付けた省略記号の印
    'data-dbsext-autofit-orig-style': 'mark', // table-columns が上限列に控える元のスタイル
    'data-dbsext-autofit-skipped': 'mark',    // table-columns が多段ヘッダ等でオートフィットを見送った印
    'data-dbsext-newtab': 'mark',      // ui-tweaks が一覧の a に付ける処理済み印
    'data-dbsext-collapsed': 'mark',   // ui-tweaks が折りたたみ見出しに付ける処理済み印
    'data-dbsext-cond-panel': 'mark',  // ui-tweaks が表示条件パネルに付ける（W1-2）
    'data-dbsext-autocollapsed': 'mark', // ui-tweaks が自動畳みのマーク（W1-2）
    'data-dbsext-hidden-back': 'mark',  // ui-tweaks が戻るボタンに付ける（W1-3）
    'data-dbsext-user-summary-th': 'mark', // ui-tweaks が純正表の会員区分・ユーザーIDヘッダに付ける印
    'data-dbsext-user-summary-td': 'mark', // ui-tweaks が純正表の会員区分・ユーザーIDセルに付ける印
    'data-dbsext-user-summary-col': 'mark', // ui-tweaks がcolgroupへ追加する会員区分・ユーザーID列の印
    // 全家族共通の表マーカー（値は portal / custom）。見た目のCSSはすべてこれを見る。
    // **`own` にしてはいけない。** ポータルが描画した表にも付けるため、own に分類すると
    // ポータル表を対象にした変化が全部「自分の仕業」になり、
    // **SPAが表を差し替えても再適用されなくなる**（core の冒頭に書いた事故そのもの）。
    'data-dbsext-table': 'mark',
    // 先頭列にチェックボックスを持つポータル表のマーカー（第2列のsticky指定に使用）
    'data-dbsext-has-selection': 'mark',
    // 自前表を包むスクロール領域。自前UIにしか付かないが、
    // 中身（自前表）は own-root を持つので closest の対象にする必要は無い。
    'data-dbsext-table-scroll': 'own-leaf',
    // 配信版（user script）が document_start で documentElement に置く合図。
    // **ポータルの要素に付ける印**なので own ではない。
    // これを own に分類すると、documentElement を対象にした変化が
    // すべて「自分の仕業」として捨てられる。
    'data-dbsext-remote-claim': 'mark'
  };

  // **`ATTR_KIND` から生成する。手で書かない。**
  // ここに `[data-dbsext]`(bodyの適用済みマーカー)や `[data-dbsext-tabled]`
  // (ポータルのテーブルに目印を付けただけのもの)が入ってはいけない。
  // 入ると、その配下で起きるポータル由来の変化まで「自分の変更」と誤判定し、
  // SPA遷移後に table-tools が二度と再適用されなくなる。
  var OWN_UI_SELECTOR = (function () {
    var list = [];
    for (var name in ATTR_KIND) {
      if (ATTR_KIND[name] === 'own-root') list.push('[' + name + ']');
    }
    return list.join(',');
  })();

  // 自前UI**全部**（root + leaf）を指すセレクタ。
  // 「オリジナルに戻す」表示（original-view.js）が、拡張の作った要素を
  // 一括で隠すために使う。ここも `ATTR_KIND` から生成し、手書きの一覧を作らない。
  var OWN_UI_SELECTOR_ALL = (function () {
    var list = [];
    for (var name in ATTR_KIND) {
      if (ATTR_KIND[name] === 'own-root' || ATTR_KIND[name] === 'own-leaf') list.push('[' + name + ']');
    }
    return list.join(',');
  })();

  function hasOwnAttribute(node) {
    if (!node || node.nodeType !== 1 || !node.attributes) return false;
    for (var i = 0; i < node.attributes.length; i++) {
      var name = node.attributes[i].name;
      // 末尾のハイフンが要る。`data-dbsext`(bodyのマーカー)は自前UIではない
      if (name.indexOf('data-dbsext-') !== 0) continue;
      // ポータル要素に付けた目印は「自前UIである」根拠にならない
      if (ATTR_KIND[name] === 'mark') continue;
      return true;
    }
    return false;
  }

  /** その要素が自前UIの一部か。祖先は自前UIのホストまでしか遡らない。 */
  function isOwnUi(node) {
    if (!node || node.nodeType !== 1) return false;
    if (hasOwnAttribute(node)) return true;
    return typeof node.closest === 'function' && !!node.closest(OWN_UI_SELECTOR);
  }

  /** その変化が自分の仕業か。追加・削除されたノードが全部自前UIなら自分の仕業とみなす。 */
  /**
   * Vue がポータル側の親要素から拡張UIのルートだけを外した場合は外部変化。
   * 拡張自身の同期DOM操作は runSuppressed() が takeRecords() で捨てるため、
   * ここで無視すると、消されたパネルやメニューを再適用できなくなる。
   */
  function isExternallyRemovedOwnRoot(mutation) {
    if (!mutation || isOwnUi(mutation.target)) return false;
    var removed = mutation.removedNodes || [];
    for (var i = 0; i < removed.length; i++) {
      var node = removed[i];
      if (!node || node.nodeType !== 1 || typeof node.hasAttribute !== 'function') continue;
      if (node.hasAttribute('data-dbsext-beacons-panel') ||
          node.hasAttribute('data-dbsext-beacons-link')) {
        return true;
      }
    }
    return false;
  }
  function isOwnMutation(mutation) {
    if (isExternallyRemovedOwnRoot(mutation)) return false;
    if (isOwnUi(mutation.target)) return true;
    var added = mutation.addedNodes || [];
    var removed = mutation.removedNodes || [];
    if (added.length === 0 && removed.length === 0) return false;

    // **要素ノードを1つも見なかったときに「自分の仕業」と言ってはいけない。**
    // テキストノードだけが差し替わる変化（ポータルが textContent を更新した等）は
    // 外部の変化である。ここで true を返すと、その変化を契機にした再適用が走らない。
    var sawElement = false;
    for (var i = 0; i < added.length; i++) {
      if (added[i].nodeType !== 1) continue;
      sawElement = true;
      if (!isOwnUi(added[i])) return false;
    }
    for (var j = 0; j < removed.length; j++) {
      if (removed[j].nodeType !== 1) continue;
      sawElement = true;
      if (!isOwnUi(removed[j])) return false;
    }
    return sawElement;
  }

  /**
   * 自前のDOM操作を包む。
   * 操作中に発生した変化は takeRecords() で捨て、監視ループに戻さない。
   * これが無いと table-tools の並べ替えが自分自身を再発火させ続ける。
   */
  function runSuppressed(name, fn, suppressMainWorldEvent) {
    var bridgeSuppressionArmed = suppressMainWorldEvent && useMainWorldDomBridge();
    if (bridgeSuppressionArmed) {
      mainWorldSuppressionPending = true;
      mainWorldSuppressionUntil = Date.now() + 500;
    }
    var completed = false;
    applying++;
    try {
      fn();
      completed = true;
    } catch (e) {
      D.core.log(name + ' エラー: ' + (e && e.message ? e.message : e), true);
    } finally {
      // appendChild が例外で完了しなかった場合は、次の外部bridge通知を
      // sort由来と誤認しないよう抑止フラグを直ちに解除する。
      if (bridgeSuppressionArmed && !completed) {
        mainWorldSuppressionPending = false;
        mainWorldSuppressionUntil = 0;
      }
      if (observer && typeof observer.takeRecords === 'function') {
        observer.takeRecords();
      }
      applying--;
    }
  }

  // 適用の順序と、変化のたびに再適用するかどうか。
  //
  // **モジュールを1本足すときに直すのは、ここ1行と `module-order.mjs` だけ。**
  // 以前は「この一覧」と「onContentChange の登録」を別々に書いていたため、
  // 片方に足し忘れると **SPA遷移で二度と再適用されない**（しかも初回は動くので
  // 気づけない）という壊れ方をした。両方をこの表から導く。
  //
  //   reapply: true  … ポータルの再描画で消える／画面ごとに要否が変わる
  //   reapply: false … 一度きりでよい（head へのCSS挿入、保存領域の初期化）
  var MODULES = [
    { name: 'skin', reapply: false, get: function () { return D.skin; } },
    { name: 'stateStore', reapply: false, get: function () { return D.stateStore; } },
    { name: 'stateForms', reapply: true, get: function () { return D.stateForms; } },
    // 車種情報はSPA遷移で入る画面。boot時には存在しない
    { name: 'vehicleKinds', reapply: true, get: function () { return D.vehicleKinds; } },
    { name: 'netStatus', reapply: true, get: function () { return D.netStatus; } },
    { name: 'tableWrap', reapply: true, get: function () { return D.tableWrap; } },
    // SPA遷移・エリア変更時に照会世代と1画面上限を先に更新する。
    { name: 'userSummary', reapply: true, get: function () { return D.userSummary; } },
    { name: 'uiTweaks', reapply: true, get: function () { return D.uiTweaks; } },
    // 車両情報1000件表示（拡張版限定・実ページ遷移方式）。
    // エリア確定を待つ必要があるため reapply:true
    { name: 'vehiclePageSize', reapply: true, get: function () { return D.vehiclePageSize; } },
    { name: 'notificationDefaults', reapply: true, get: function () { return D.notificationDefaults; } },
    // body直下の固定要素（消えないはず）だが、冪等なので保険として再適用する。
    // 「boot時1回だけ」がボタン消失の原因だったため、同じ落とし穴を残さない。
    { name: 'upsell', reapply: true, get: function () { return D.upsell; } },
    { name: 'mapLauncher', reapply: true, get: function () { return D.mapLauncher; } },
    { name: 'beacons', reapply: true, get: function () { return D.beacons; } },
    { name: 'vehicleProblems', reapply: true, get: function () { return D.vehicleProblems; } },
    // 契約§6の限定例外（AGENTS.md参照）。/ports 限定。ポータル再描画のたびに
    // 再確認が必要（エリア切替・SPA遷移で一覧が変わるため）reapply:true
    { name: 'portBulkActions', reapply: true, get: function () { return D.portBulkActions; } },
    { name: 'tableColumns', reapply: true, get: function () { return D.tableColumns; } },
    { name: 'tableTools', reapply: true, get: function () { return D.tableTools; } },
    // 「オリジナルに戻す」トグルボタン。body直下の固定要素
    { name: 'originalView', reapply: true, get: function () { return D.originalView; } },
    { name: 'corporateInvoices', reapply: true, get: function () { return D.corporateInvoices; } }
  ];

  function applyOne(entry, label) {
    var mod = entry.get();
    if (!mod || typeof mod.apply !== 'function') return;
    runSuppressed(entry.name + '.apply' + label, function () { mod.apply(); });
  }

  D.core = {
    // 「オリジナルに戻す」表示（original-view.js）が使う。自前UI全部を指すセレクタ
    OWN_UI_SELECTOR_ALL: OWN_UI_SELECTOR_ALL,

    /**
     * 統一ログ出力
     * @param {string} message ログメッセージ
     * @param {boolean} [isError] エラーまたは警告の場合はtrue
     */
    log: function (message, isError) {
      var formatted = '[dbsext] ' + message;
      if (isError) {
        console.warn(formatted);
      } else {
        console.log(formatted);
      }
    },

    /**
     * すでに拡張が適用済みか確認
     *
     * **この判定は、ブックマークレット（α）と拡張（β）が同じページに
     * 重なった場合の安全装置としても働く。** 実測で確認済み（2026-08-10、
     * `tests/test_bookmarklet_over_extension.js`）。
     *
     * ブックマークレットはページのMAINワールドで、拡張はISOLATED/USER_SCRIPT
     * ワールドで動く。`window.DBSEXT` はワールドごとに別物だが、
     * **`document`（DOM）だけは共有される。** この関数が見ているのは
     * `document.body` の属性であり、どちらの世界から呼んでも同じ答えになる。
     *
     * そのため「拡張が適用済みの画面でブックマークレットを押す」
     * （またはその逆）としても、後から来た側は `boot()` の入口で即座に
     * 戻り、モジュールの `apply()` は一切呼ばれない
     * （各モジュール自身の冪等性チェックに頼らず、ここで止まる）。
     * 先着した側の版（`D.VERSION`）を上書きすることもない。
     *
     * @returns {boolean}
     */
    isApplied: function () {
      if (typeof document === 'undefined' || !document.body) {
        return false;
      }
      return document.body.hasAttribute(D.CONFIG.MARKER_ATTR);
    },

    /**
     * 拡張の起動（冪等）
     */
    boot: function () {
      if (D.core.isApplied()) {
        D.core.log('既に適用済み');
        return;
      }

      if (typeof document !== 'undefined' && document.body) {
        document.body.setAttribute(D.CONFIG.MARKER_ATTR, D.VERSION);
      }

      // **先に監視を張ってから適用する。** 適用中の変化は runSuppressed が捨てる。
      // 再適用は表の順序どおりに回す（適用順に依存する組み合わせがあるため）。
      D.core.onContentChange(function () {
        for (var r = 0; r < MODULES.length; r++) {
          if (MODULES[r].reapply) applyOne(MODULES[r], ' 再適用');
        }
      });

      for (var i = 0; i < MODULES.length; i++) {
        applyOne(MODULES[i], '');
      }
    },

    /**
     * reapply:true の全モジュールを、待たずにいますぐ再適用する。
     *
     * 通常はポータルのDOM変化を200msデバウンスで検知してから再適用するが、
     * 「オリジナルに戻す」を解除した直後のように、**変化のきっかけがDOM変異
     * ではなく自分の操作**である場面では、次の変化を待たずに即座に元へ戻したい。
     */
    reapplyAll: function () {
      for (var r = 0; r < MODULES.length; r++) {
        if (MODULES[r].reapply) applyOne(MODULES[r], ' reapplyAll');
      }
    },

    /**
     * コンテンツ領域の変更監視（200ms デバウンス、自前要素の変化は除外）
     * @param {function} callback
     */
    onContentChange: function (callback) {
      setupPageshowListener();

      var restartingExhaustedCycle = !observer && !reconnectTimer && !isConnecting &&
        reconnectIndex >= RECONNECT_DELAYS.length;

      if (typeof callback === 'function') {
        contentCallbacks.push(callback);
      }

      if (restartingExhaustedCycle) {
        reconnectIndex = 0;
      }

      // 枯渇後の明示的な再開も recovery である。即時接続に成功した場合も、
      // retry 経由の成功と同様に登録済み callback を正確に1バッチ実行する。
      tryConnect(restartingExhaustedCycle);
    },

    runSuppressed: runSuppressed,

    _getObserver: function () {
      return observer;
    },
    _getReconnectIndex: function () {
      return reconnectIndex;
    },
    _resetStateForTest: function () {
      stopObserverState();
      contentCallbacks = [];
      reconnectIndex = 0;
      isConnecting = false;
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 入力状態キャッシュ基盤モジュール
 * localStorage / sessionStorage を用いた状態の安全な保存・復元・管理を担当
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var SCHEMA_VERSION = 1;
  var KEY_PREFIX = 'dbsext:v' + SCHEMA_VERSION + ':';
  var DEFAULT_TTL_MS = 8 * 60 * 60 * 1000; // 既定は8時間（1営業日想定: 28800000ms）
  var MAX_VALUE_BYTES = 32 * 1024; // 1キーあたり32KB上限

  function getStorage(scope) {
    if (typeof window === 'undefined') return null;
    try {
      if (scope === 'local') {
        return window.localStorage;
      }
      return window.sessionStorage;
    } catch (e) {
      return null;
    }
  }

  /**
   * screen パスの正規化
   * 例: /users/123 -> /users
   */
  function normalizeScreen(screen) {
    if (!screen || typeof screen !== 'string') {
      if (typeof location !== 'undefined' && location.pathname) {
        screen = location.pathname;
      } else {
        screen = '/';
      }
    }
    // 先頭スラッシュを付与
    if (screen.charAt(0) !== '/') {
      screen = '/' + screen;
    }
    // 連続スラッシュを単一化
    screen = screen.replace(/\/+/g, '/');
    // クエリやハッシュを除去
    screen = screen.split('?')[0].split('#')[0];
    // 末尾の数値IDやUUIDセグメントを除去 (/users/123 -> /users)
    screen = screen.replace(/\/([0-9]+|[0-9a-fA-F-]{36})$/, '');
    // 末尾スラッシュ除去（ルート '/' 単体は保持）
    if (screen.length > 1 && screen.charAt(screen.length - 1) === '/') {
      screen = screen.slice(0, -1);
    }
    return screen || '/';
  }

  function buildKey(screen, feature) {
    var normScreen = normalizeScreen(screen);
    return KEY_PREFIX + normScreen + ':' + (feature || '');
  }

  D.stateStore = {
    SCHEMA_VERSION: SCHEMA_VERSION,
    DEFAULT_TTL_MS: DEFAULT_TTL_MS,
    MAX_VALUE_BYTES: MAX_VALUE_BYTES,
    normalizeScreen: normalizeScreen,

    /**
     * 値を保存する
     * @param {string} screen 対象画面パス
     * @param {string} feature 機能・項目名
     * @param {*} value 保存する値
     * @param {Object} [opts] { scope: 'session'|'local', ttlMs: number }
     * @returns {boolean} 保存成功なら true
     */
    save: function (screen, feature, value, opts) {
      opts = opts || {};
      var scope = opts.scope || 'session'; // 既定は session
      var ttlMs = (typeof opts.ttlMs === 'number' && opts.ttlMs > 0) ? opts.ttlMs : DEFAULT_TTL_MS;
      var storage = getStorage(scope);
      if (!storage) return false;

      var key = buildKey(screen, feature);
      var record = {
        v: SCHEMA_VERSION,
        at: Date.now(),
        ttl: ttlMs,
        data: value
      };

      try {
        var json = JSON.stringify(record);
        var size = (typeof Blob !== 'undefined') ? new Blob([json]).size : json.length;
        if (size > MAX_VALUE_BYTES) {
          if (D.core && typeof D.core.log === 'function') {
            D.core.log('stateStore.save: 32KB超過のため保存をスキップしました: ' + key + ' (' + size + ' bytes)', true);
          }
          return false;
        }
        storage.setItem(key, json);
        return true;
      } catch (e) {
        if (D.core && typeof D.core.log === 'function') {
          D.core.log('stateStore.save エラー: ' + (e && e.message ? e.message : e), true);
        }
        return false;
      }
    },

    /**
     * 保存された値を読み出す（期限切れ・版違い・壊れたJSONは null を返し、キーも削除）
     * @param {string} screen 対象画面パス
     * @param {string} feature 機能・項目名
     * @returns {*} 保存された値、または null
     */
    load: function (screen, feature) {
      var key = buildKey(screen, feature);
      var storages = [getStorage('session'), getStorage('local')];

      for (var i = 0; i < storages.length; i++) {
        var storage = storages[i];
        if (!storage) continue;

        try {
          var raw = storage.getItem(key);
          if (raw === null || raw === undefined) continue;

          var obj;
          try {
            obj = JSON.parse(raw);
          } catch (jsonErr) {
            // 壊れたJSONは削除して null
            try { storage.removeItem(key); } catch (e) {}
            continue;
          }

          if (!obj || typeof obj !== 'object') {
            try { storage.removeItem(key); } catch (e) {}
            continue;
          }

          // 版違い判定
          if (obj.v !== SCHEMA_VERSION) {
            try { storage.removeItem(key); } catch (e) {}
            return null;
          }

          // 期限切れ判定
          var now = Date.now();
          var at = typeof obj.at === 'number' ? obj.at : 0;
          var ttl = typeof obj.ttl === 'number' ? obj.ttl : DEFAULT_TTL_MS;
          if (now > at + ttl) {
            try { storage.removeItem(key); } catch (e) {}
            return null;
          }

          return obj.data;
        } catch (e) {
          // ストレージ例外時は null
          return null;
        }
      }
      return null;
    },

    /**
     * 特定の画面・項目の保存内容を削除する
     */
    clear: function (screen, feature) {
      var key = buildKey(screen, feature);
      var storages = [getStorage('session'), getStorage('local')];
      for (var i = 0; i < storages.length; i++) {
        var storage = storages[i];
        if (!storage) continue;
        try {
          storage.removeItem(key);
        } catch (e) {}
      }
    },

    /**
     * dbsext: で始まるすべてのキーを削除する（他人のキーは消さない）
     */
    clearAll: function () {
      var storages = [getStorage('session'), getStorage('local')];
      for (var i = 0; i < storages.length; i++) {
        var storage = storages[i];
        if (!storage) continue;
        try {
          var keysToRemove = [];
          for (var j = 0; j < storage.length; j++) {
            var k = storage.key(j);
            if (k && k.indexOf('dbsext:') === 0) {
              keysToRemove.push(k);
            }
          }
          for (var m = 0; m < keysToRemove.length; m++) {
            storage.removeItem(keysToRemove[m]);
          }
        } catch (e) {}
      }
    },

    /**
     * 保存されている dbsext:* の全一覧を返す
     * @returns {Array<Object>}
     */
    list: function () {
      var result = [];
      var storages = [
        { name: 'session', store: getStorage('session') },
        { name: 'local', store: getStorage('local') }
      ];

      for (var i = 0; i < storages.length; i++) {
        var item = storages[i];
        var storage = item.store;
        if (!storage) continue;
        try {
          for (var j = 0; j < storage.length; j++) {
            var key = storage.key(j);
            if (key && key.indexOf('dbsext:') === 0) {
              var raw = storage.getItem(key);
              var parsed = null;
              try {
                parsed = JSON.parse(raw);
              } catch (e) {}

              var parts = key.split(':');
              var screen = parts[2] || '';
              var feature = parts.slice(3).join(':');

              result.push({
                storage: item.name,
                key: key,
                screen: screen,
                feature: feature,
                v: parsed && parsed.v !== undefined ? parsed.v : null,
                at: parsed && parsed.at !== undefined ? parsed.at : null,
                ttl: parsed && parsed.ttl !== undefined ? parsed.ttl : null,
                data: parsed && parsed.data !== undefined ? parsed.data : null
              });
            }
          }
        } catch (e) {}
      }
      return result;
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 画面入力宣言表・復元モジュール
 * 各画面の宣言に基づき、エリア選択などの入力状態の自動適用と安全弁UIを提供する
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var appliedInTab = false;
  var DIALOG_MAX_ATTEMPTS = 30; // 30回 × 50ms = 1.5秒
  var NOTICE_ATTR = 'data-dbsext-state-forms';

  /**
   * ヘッダのエリア選択トリガー要素を取得
   */
  // エリア表示の文言。実測では `エリア未選択` / `6エリア選択中` の2形。
  // **単に「エリア」を含むかで探してはいけない。**
  // サイドバーのメニュー項目 `エリア情報` も `.cursor-pointer` を持っており
  // （実測DOM。`tests/fixtures/mock-portal.html` 参照）、そちらを掴むと
  // **クリックで `/areas` へ画面遷移してしまう**。
  var AREA_LABEL_RE = /エリア(未選択|選択中)/;

  function getHeaderAreaElement() {
    if (typeof document === 'undefined') return null;

    // 1. 実測で確定している具体的なセレクタを最優先で試す
    var exact = document.querySelector('p.col-span-3.cursor-pointer.text-right');
    if (exact && AREA_LABEL_RE.test(exact.textContent || '')) return exact;

    // 2. 退避: 文言が一致するものだけを候補にする。
    //    さらに**リンクを含む/リンクである要素は除く**（メニュー項目は必ず a を持つ）。
    //    候補が複数あるときは、**最も文字数の少ないもの**を採る。
    //    ヘッダ全体を包む大きな div も文言を含んでしまうため、
    //    「最も内側＝最も短い」ものが目的の要素になる。
    var candidates = document.querySelectorAll('.cursor-pointer');
    var best = null;
    var bestLen = Infinity;
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      var text = (el.textContent || '').trim();
      if (!AREA_LABEL_RE.test(text)) continue;
      if (el.tagName === 'A') continue;
      if (typeof el.querySelector === 'function' && el.querySelector('a[href]')) continue;
      if (text.length < bestLen) {
        bestLen = text.length;
        best = el;
      }
    }
    return best;
  }

  /**
   * 現在開いているエリア選択ダイアログを取得
   */
  function getVisibleAreaDialog() {
    if (typeof document === 'undefined') return null;
    var dialogs = document.querySelectorAll('[role="dialog"], .el-dialog');
    for (var i = 0; i < dialogs.length; i++) {
      var d = dialogs[i];
      if ((d.textContent || '').indexOf('エリア選択') < 0) continue;
      if (isHiddenElement(d)) continue;
      return d;
    }
    return null;
  }

  /**
   * 隠れている要素か。
   *
   * **ここを緩くしてはいけない。** Element Plus は閉じたダイアログを
   * DOM に残したまま親を `display:none` にする。隠れたダイアログを
   * 「開いている」と誤認すると、**見えていないダイアログのチェックボックスを操作して
   * 「選択」まで押してしまう**（＝利用者の意図しない表示範囲が適用される）。
   */
  function isHiddenElement(el) {
    // 祖先を辿る。`nodeType` の有無に依存しない（親が無くなったら終わり）
    for (var node = el; node; node = node.parentElement) {
      var style = node.style;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
      if (typeof getComputedStyle === 'function') {
        var cs = getComputedStyle(node);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      }
    }
    // レイアウトを持たない＝画面に出ていない（position:fixed は offsetParent が null になるため除く）
    if (typeof el.getBoundingClientRect === 'function') {
      var rect = el.getBoundingClientRect();
      if (rect && rect.width === 0 && rect.height === 0) return true;
    }
    return false;
  }

  /**
   * ダイアログ内でチェックされているエリア名の一覧を取得
   */
  function getCheckedAreaNamesFromDialog(dialog) {
    var names = [];
    if (!dialog) return names;
    var checkboxes = dialog.querySelectorAll('.el-checkbox');
    for (var i = 0; i < checkboxes.length; i++) {
      var cb = checkboxes[i];
      var label = (cb.querySelector('.el-checkbox__label') || cb).textContent.trim();
      if (label === 'すべて選択' || !label) continue;

      var isChecked = cb.classList.contains('is-checked');
      var input = cb.querySelector('input[type="checkbox"]');
      if (input && input.checked) {
        isChecked = true;
      }
      if (isChecked) {
        names.push(label);
      }
    }
    return names;
  }

  /**
   * 通知UIを削除する
   */
  function removeNoticeUI() {
    if (typeof document === 'undefined') return;
    var notices = document.querySelectorAll('[' + NOTICE_ATTR + ']');
    for (var i = 0; i < notices.length; i++) {
      if (notices[i].parentNode) {
        notices[i].parentNode.removeChild(notices[i]); // dbsext:own-ui
      }
    }
  }

  /**
   * 自動適用完了時の通知バーを表示（安全弁 2 & 3）
   */
  function showAutoAppliedNotice(areaNames) {
    if (typeof document === 'undefined' || !document.body) return;
    removeNoticeUI();

    var namesStr = Array.isArray(areaNames) ? areaNames.join(', ') : String(areaNames);

    var container = document.createElement('div');
    container.setAttribute(NOTICE_ATTR, '1');
    // **画面の右上に出す。**
    // 以前は左下（bottom:12px; left:300px）に出していたが、
    // 表や操作の邪魔になると指摘された。右上は情報の通知に使われる定位置で、
    // 表本体にもサイドバーにも重ならない。
    container.style.cssText = [
      'position: fixed',
      'top: 8px',
      'right: 8px',
      'max-width: 40vw',
      'z-index: 2147482990',
      'background-color: #0b5cab',
      'color: #ffffff',
      'padding: 8px 14px',
      'border-radius: 6px',
      'box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25)',
      'font-size: 12px',
      'display: flex',
      'align-items: center',
      'gap: 12px',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
    ].join(';');

    var textSpan = document.createElement('span');
    textSpan.className = 'dbsext-state-notice-text';
    textSpan.textContent = 'エリアを自動で選択しました: ' + namesStr;
    container.appendChild(textSpan);

    // 「エリアを選び直す」ボタン
    var reselectBtn = document.createElement('button');
    reselectBtn.type = 'button';
    reselectBtn.className = 'dbsext-state-reselect-btn';
    reselectBtn.textContent = 'エリアを選び直す';
    reselectBtn.style.cssText = [
      'background: #ffffff',
      'color: #083f75',
      'border: none',
      'border-radius: 4px',
      'padding: 4px 8px',
      'font-size: 11px',
      'font-weight: bold',
      'cursor: pointer'
    ].join(';');
    reselectBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var headerArea = getHeaderAreaElement();
      if (headerArea) {
        headerArea.click();
      }
      removeNoticeUI();
    });
    container.appendChild(reselectBtn);

    // 閉じるボタン
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = [
      'background: none',
      'border: none',
      'color: #ffffff',
      'font-size: 12px',
      'cursor: pointer',
      'padding: 0 4px'
    ].join(';');
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      removeNoticeUI();
    });
    container.appendChild(closeBtn);

    document.body.appendChild(container);
  }

  /**
   * エリア選択ダイアログを自動操作して保存エリアを適用する
   */
  function restoreAreaSelection(targetAreaNames, callback) {
    if (!targetAreaNames || !Array.isArray(targetAreaNames) || targetAreaNames.length === 0) {
      if (typeof callback === 'function') callback(false);
      return;
    }

    var headerArea = getHeaderAreaElement();
    if (!headerArea) {
      if (typeof callback === 'function') callback(false);
      return;
    }

    // 1. ヘッダのエリア要素をクリックしてダイアログを開く
    headerArea.click();

    // 2. 再帰 setTimeout でダイアログの出現を待つ（上限回数を設定）
    var attempts = 0;
    function pollDialog() {
      attempts++;
      var dialog = getVisibleAreaDialog();
      if (dialog) {
        applyCheckboxesAndSelect(dialog, targetAreaNames, callback);
      } else if (attempts < DIALOG_MAX_ATTEMPTS) {
        setTimeout(pollDialog, 50);
      } else {
        if (typeof callback === 'function') callback(false);
      }
    }

    setTimeout(pollDialog, 50);
  }

  /**
   * ダイアログ内のチェックボックスをクリック操作し、「選択」ボタンを押す
   */
  function applyCheckboxesAndSelect(dialog, targetAreaNames, callback) {
    var checkboxes = dialog.querySelectorAll('.el-checkbox');
    var targetSet = {};
    for (var k = 0; k < targetAreaNames.length; k++) {
      targetSet[targetAreaNames[k]] = true;
    }

    // **保存したエリアが今のダイアログに何件あるかを数える。**
    // 権限エリアの変更やエリア名の改称で、保存値が現在の選択肢に無いことがある。
    // 1件も一致しないまま「選択」を押すと、**空の選択が適用されたうえで
    // 「自動で選択しました」と表示される**（＝静かな不一致）。
    var matched = [];

    for (var i = 0; i < checkboxes.length; i++) {
      var cb = checkboxes[i];
      var label = (cb.querySelector('.el-checkbox__label') || cb).textContent.trim();
      if (label === 'すべて選択' || !label) continue;

      var isChecked = cb.classList.contains('is-checked');
      var input = cb.querySelector('input[type="checkbox"]');
      if (input && input.checked) {
        isChecked = true;
      }

      var shouldBeChecked = !!targetSet[label];
      if (shouldBeChecked) matched.push(label);
      if (shouldBeChecked !== isChecked) {
        // ネイティブ click() で Element Plus の状態を更新
        cb.click();
      }
    }

    // 1件も一致しないなら**何も適用せずに諦める**。
    // 中途半端に適用して成功を名乗るより、黙って元のまま（＝エリア未選択）の方が安全。
    if (matched.length === 0) {
      if (D.core && typeof D.core.log === 'function') {
        D.core.log('エリアの自動適用を中止: 保存したエリアが現在の選択肢に無い', true);
      }
      if (typeof callback === 'function') callback(false);
      return;
    }

    // 4. 「選択」ボタンをクリック（invisible クラスが無いもの）
    var buttons = dialog.querySelectorAll('button');
    var selectBtn = null;
    for (var j = 0; j < buttons.length; j++) {
      var btn = buttons[j];
      var text = (btn.textContent || '').trim();
      if (text === '選択' && !btn.classList.contains('invisible') && btn.style.display !== 'none') {
        selectBtn = btn;
        break;
      }
    }

    if (selectBtn) {
      selectBtn.click();
      // **実際に適用できた分だけを表示する。** 保存値をそのまま並べると、
      // 一部しか一致していないときに利用者が見ている範囲を誤認する。
      showAutoAppliedNotice(matched);
      if (typeof callback === 'function') callback(true);
    } else {
      if (typeof callback === 'function') callback(false);
    }
  }

  // ユーザー自身の手動操作でエリアが選択されたときのキャプチャ監視
  function attachManualCaptureListener() {
    if (typeof document === 'undefined') return;
    if (document.__dbsext_state_forms_listener) return;
    document.__dbsext_state_forms_listener = true;

    document.addEventListener('click', function (e) {
      var target = e.target;
      if (!target) return;
      var btn = (typeof target.closest === 'function') ? target.closest('button') : null;
      if (!btn && target.tagName === 'BUTTON') {
        btn = target;
      }
      if (!btn) return;

      var text = (btn.textContent || '').trim();
      if (text === '選択') {
        var dialog = (typeof btn.closest === 'function') ? btn.closest('[role="dialog"], .el-dialog') : null;
        if (!dialog) {
          dialog = getVisibleAreaDialog();
        }
        if (dialog && (dialog.textContent || '').indexOf('エリア選択') >= 0) {
          var names = getCheckedAreaNamesFromDialog(dialog);
          if (!D.stateStore) return;

          if (names && names.length > 0) {
            if (typeof D.stateStore.save === 'function') {
              D.stateStore.save('/', 'areaSelection', names, { scope: 'local' });
            }
          } else if (typeof D.stateStore.clear === 'function') {
            // **チェックを全部外して「選択」を押した＝「エリアなし」という明示の意思表示。**
            // ここで保存値を消さないと、次回の起動で拡張が古いエリアを
            // 自動適用し、**利用者が自分で解除したはずの範囲が黙って戻る**。
            // 利用者の明示的な操作を、拡張が後から打ち消してはいけない。
            D.stateStore.clear('/', 'areaSelection');
            if (D.core && typeof D.core.log === 'function') {
              D.core.log('エリアが全解除されたため、保存していたエリアを消去した');
            }
          }
          // 自動適用中でなくても、利用者が自分で選び直したら通知は用済み
          removeNoticeUI();
        }
      }
    }, true);
  }

  D.stateForms = {
    DECLARATIONS: [
      {
        screen: '/',
        feature: 'areaSelection',
        scope: 'local',
        label: 'エリア選択',
        capture: function () {
          var dialog = getVisibleAreaDialog();
          if (dialog) {
            return getCheckedAreaNamesFromDialog(dialog);
          }
          if (D.stateStore && typeof D.stateStore.load === 'function') {
            return D.stateStore.load('/', 'areaSelection');
          }
          return null;
        },
        restore: function (value, callback) {
          restoreAreaSelection(value, callback);
        }
      }
    ],

    /**
     * 自動適用（安全弁チェック付き）
     */
    apply: function () {
      attachManualCaptureListener();

      // 安全弁 0: **トップ画面でしか自動適用しない**
      //
      // エリアを適用するとポータルが再描画され、**トップ画面へ戻される**。
      // 一覧から「別タブで開く」で個別画面を開いた場合、そのタブはエリア未選択なので
      // 自動適用が走り、**利用者が開こうとした画面が消えてトップに飛ばされる**
      // （現場から報告された実害。ポート情報→ポート識別番号で再現）。
      //
      // 通常ポータルを開いたときの入口はトップ画面なので、そこだけで適用すれば足りる。
      // SPA内で一覧へ移動する頃には、すでに適用済みになっている。
      //
      // **利用者が明示的に開いた画面を、拡張が勝手に別の画面へ移してはいけない。**
      if (typeof location !== 'undefined' && location.pathname &&
          location.pathname !== '/' && location.pathname !== '') {
        return;
      }

      // 安全弁 1: 同じタブで二度自動適用しない
      if (appliedInTab) {
        return;
      }

      // 安全弁 2: 保存されたエリアがあるか（初回は自動適用しない）
      if (!D.stateStore || typeof D.stateStore.load !== 'function') {
        return;
      }
      var savedAreas = D.stateStore.load('/', 'areaSelection');
      if (!savedAreas || !Array.isArray(savedAreas) || savedAreas.length === 0) {
        return;
      }

      // 安全弁 3: 現在のヘッダが「エリア未選択」である（すでに選ばれているなら触らない）
      var headerArea = getHeaderAreaElement();
      if (!headerArea) {
        return;
      }
      var headerText = (headerArea.textContent || '').trim();
      if (headerText.indexOf('エリア未選択') === -1) {
        return;
      }

      // 条件をすべて満たしたため自動適用を実施
      appliedInTab = true;
      restoreAreaSelection(savedAreas);
    },

    _hasAppliedInTab: function () {
      return appliedInTab;
    },
    _resetAppliedInTab: function () {
      appliedInTab = false;
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * 車種情報画面（/areas/vehicle-kinds）の初期表示
 *
 * この画面は開いた直後だと**何も表示されていない**。エリアを選んで「検索」を
 * 押して初めて中身が出る。エリアの選択肢が1つしかない利用者にとって、この
 * 操作は毎回同じ結果にしかならないため、拡張が代わりに済ませておく。
 *
 * ---------------------------------------------------------------------------
 * **選択肢がちょうど1つのときだけ**自動で選ぶ
 * ---------------------------------------------------------------------------
 * 2つ以上あるなら、どれを選ぶかは利用者の意思である。拡張が勝手に決めると
 * 「自分が選んだつもりのない範囲」を見せることになり、しかも画面上は
 * ふつうに検索済みに見えるため**間違いに気づけない**。
 * だから複数あるときは何もせず、開いた選択肢も**閉じて元の見た目に戻す**。
 *
 * 押すのは「検索」だけである。解錠・再配置・メンテナンス等の操作系には
 * 一切触れない（契約§6）。検索は読み取りであり、画面の状態も変えない。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var TARGET_PATH = '/areas/vehicle-kinds';
  var DROPDOWN_MAX_ATTEMPTS = 30; // 30回 × 50ms = 1.5秒
  var AFTER_PICK_MS = 50;
  var HYDRATION_RETRY_MAX = 3;
  var HYDRATION_RETRY_DELAY_MS = 500;

  // 画面ごとに1回だけ試す。SPA遷移でこの画面へ入り直したときは再び試す
  var lastPath = null;
  var triedOnThisScreen = false;
  var running = false;
  var currentGeneration = 0;
  var pendingTimeouts = [];
  var autoSelectedName = null;
  var autoSelectionGuard = null;
  var hydrationRetryCount = 0;

  function clearAutoSelectionGuard() {
    var guard = autoSelectionGuard;
    autoSelectionGuard = null;
    if (!guard || !guard.select || typeof guard.select.removeEventListener !== 'function') return;
    for (var i = 0; i < guard.events.length; i++) {
      try { guard.select.removeEventListener(guard.events[i], guard.invalidate, true); } catch (e) {}
    }
  }

  function armAutoSelectionGuard(select, gen) {
    clearAutoSelectionGuard();
    var guard = { select: select, generation: gen, valid: true, events: ['click', 'input', 'change'] };
    guard.invalidate = function () { guard.valid = false; };
    if (select && typeof select.addEventListener === 'function') {
      for (var i = 0; i < guard.events.length; i++) {
        try { select.addEventListener(guard.events[i], guard.invalidate, true); } catch (e) {}
      }
    }
    autoSelectionGuard = guard;
  }

  function ownsAutoSelection(select, gen, name) {
    return !!(autoSelectionGuard && autoSelectionGuard.valid &&
      autoSelectionGuard.select === select && autoSelectionGuard.generation === gen &&
      autoSelectedName === name);
  }

  function log(message, isError) {
    if (D && D.core && typeof D.core.log === 'function') {
      D.core.log(message, isError);
    }
  }

  function currentPath() {
    if (typeof location === 'undefined' || !location.pathname) return '';
    return location.pathname.replace(/\/+$/, '') || '/';
  }

  function clearPendingTimeouts() {
    for (var i = 0; i < pendingTimeouts.length; i++) {
      try { clearTimeout(pendingTimeouts[i]); } catch (e) {}
    }
    pendingTimeouts = [];
  }

  function addTimeout(fn, delay) {
    var timerId;
    timerId = setTimeout(function () {
      var idx = pendingTimeouts.indexOf(timerId);
      if (idx >= 0) pendingTimeouts.splice(idx, 1);
      fn();
    }, delay);
    pendingTimeouts.push(timerId);
    return timerId;
  }

  function isNodeConnected(node) {
    if (!node) return false;
    if (typeof node.isConnected === 'boolean') return node.isConnected;
    if (typeof document !== 'undefined') {
      if (document.documentElement && typeof document.documentElement.contains === 'function') {
        return document.documentElement.contains(node);
      }
      if (document.body && typeof document.body.contains === 'function') {
        return document.body.contains(node);
      }
    }
    return true;
  }

  /**
   * 隠れている要素か。
   *
   * Element Plus は閉じた選択肢リストを DOM に残したまま隠す。
   * 隠れたリストを「開いている」と誤認すると、**見えていない選択肢を
   * クリックしてしまう**（＝利用者の意図しないエリアが適用される）。
   */
  function isHiddenElement(el) {
    for (var node = el; node; node = node.parentElement) {
      var style = node.style;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
      if (typeof getComputedStyle === 'function') {
        var cs = getComputedStyle(node);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      }
    }
    if (typeof el.getBoundingClientRect === 'function') {
      var rect = el.getBoundingClientRect();
      if (rect && rect.width === 0 && rect.height === 0) return true;
    }
    return false;
  }

  function visibleAll(selector) {
    if (typeof document === 'undefined') return [];
    var nodes = document.querySelectorAll(selector);
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      if (!isHiddenElement(nodes[i])) out.push(nodes[i]);
    }
    return out;
  }

  /** 開いている選択肢リスト（Element Plus は body 直下へ出す） */
  function getVisibleDropdowns() {
    return visibleAll('.el-select-dropdown');
  }

  function labelTextOf(select) {
    var item = (typeof select.closest === 'function') ? select.closest('.el-form-item') : null;
    if (!item) return '';
    var label = item.querySelector('.el-form-item__label');
    return label ? (label.textContent || '').trim() : '';
  }

  /**
   * エリアの選択欄を取る。
   *
   * 実測ではこの画面の選択欄は1つだけである。**複数見えたときは、
   * エリアだと確信できるものが無い限り触らない。**別の条件欄を勝手に
   * 変えるくらいなら、何もしない方がよい。
   */
  function getAreaSelect() {
    var selects = visibleAll('.el-select');
    if (selects.length === 0) return null;
    if (selects.length === 1) return selects[0];
    for (var i = 0; i < selects.length; i++) {
      if (labelTextOf(selects[i]).indexOf('エリア') >= 0) return selects[i];
    }
    return null;
  }

  function getTrigger(select) {
    return select.querySelector('.el-select__wrapper') ||
      select.querySelector('.el-input__wrapper') ||
      select.querySelector('input') ||
      select;
  }

  /** すでに何か選ばれているか（利用者が選んだものを上書きしない） */
  function hasSelectedValue(select) {
    var picked = select.querySelector('.el-select__selected-item, .el-select__tags-text');
    if (picked && (picked.textContent || '').trim()) return true;
    var input = select.querySelector('input');
    if (input && typeof input.value === 'string' && input.value.trim()) return true;
    return false;
  }

  function selectedValueText(select) {
    var picked = select.querySelector('.el-select__selected-item, .el-select__tags-text');
    if (picked && (picked.textContent || '').trim()) return (picked.textContent || '').trim();
    var input = select.querySelector('input');
    return input && typeof input.value === 'string' ? input.value.trim() : '';
  }

  /** 選べる選択肢だけを返す（無効・非表示は除く） */
  function getSelectableOptions(dropdown) {
    var items = dropdown.querySelectorAll('.el-select-dropdown__item');
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.classList && item.classList.contains('is-disabled')) continue;
      if (isHiddenElement(item)) continue;
      out.push(item);
    }
    return out;
  }

  function getSearchButton() {
    if (typeof document === 'undefined') return null;
    var buttons = document.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      if ((btn.textContent || '').trim() !== '検索') continue;
      if (btn.disabled) continue;
      if (isHiddenElement(btn)) continue;
      return btn;
    }
    return null;
  }

  /** すでに検索済み（表が出ている）なら触らない */
  function alreadySearched() {
    if (typeof document === 'undefined') return false;
    var tables = document.querySelectorAll('.el-table');
    for (var i = 0; i < tables.length; i++) {
      if (tables[i].querySelectorAll('tbody tr').length > 0) return true;
    }
    return false;
  }

  function finishSuccess(gen) {
    if (gen === currentGeneration) {
      running = false;
      triedOnThisScreen = true;
      clearAutoSelectionGuard();
    }
  }

  function finishFailure(gen, preserveAutoSelection) {
    if (gen === currentGeneration) {
      running = false;
      triedOnThisScreen = false;
      clearPendingTimeouts();
      if (!preserveAutoSelection) {
        autoSelectedName = null;
        clearAutoSelectionGuard();
      }
    }
  }

  function safeClick(node, desc) {
    try {
      if (node && typeof node.click === 'function') {
        node.click();
        return true;
      }
    } catch (e) {
      log('車種情報: ' + desc + 'のクリックに失敗しました: ' + (e && e.message ? e.message : e), true);
      return false;
    }
    log('車種情報: ' + desc + 'のクリック要素が無効です', true);
    return false;
  }

  /** 選択肢リストが開いたあとの処理 */
  function onDropdownReady(gen, select, trigger, dropdown) {
    if (gen !== currentGeneration || currentPath() !== TARGET_PATH) {
      finishFailure(gen);
      return;
    }
    if (!isNodeConnected(select) || !isNodeConnected(trigger) || !isNodeConnected(dropdown)) {
      finishFailure(gen);
      return;
    }

    var options = getSelectableOptions(dropdown);

    if (options.length !== 1) {
      // **開けたままにしない。** 利用者から見て「勝手に何か開いた」状態を残さない
      if (!safeClick(trigger, '選択肢閉じトリガー')) {
        finishFailure(gen);
        return;
      }
      log('車種情報: エリアの選択肢が' + options.length + '件のため自動選択しません');
      finishSuccess(gen);
      return;
    }

    var name = (options[0].textContent || '').trim();
    if (!safeClick(options[0], '選択肢')) {
      finishFailure(gen);
      return;
    }
    autoSelectedName = name;
    armAutoSelectionGuard(select, gen);

    addTimeout(function () {
      if (gen !== currentGeneration || currentPath() !== TARGET_PATH) {
        finishFailure(gen);
        return;
      }
      if (!isNodeConnected(select) || !isNodeConnected(trigger) || !isNodeConnected(dropdown)) {
        finishFailure(gen);
        return;
      }
      if (!ownsAutoSelection(select, gen, name)) {
        finishFailure(gen);
        return;
      }
      var btn = getSearchButton();
      if (!btn || !isNodeConnected(btn)) {
        log('車種情報: 検索ボタンが見つからないため、選択のみで止めました', true);
        finishFailure(gen, true);
        return;
      }
      if (safeClick(btn, '検索ボタン')) {
        log('車種情報: エリア「' + name + '」を選んで検索しました');
        finishSuccess(gen);
      } else {
        finishFailure(gen, true);
      }
    }, AFTER_PICK_MS);
  }

  function openAndPick(gen, select) {
    var before = getVisibleDropdowns();
    var trigger = getTrigger(select);
    if (!trigger || !safeClick(trigger, '開くトリガー')) {
      finishFailure(gen);
      return;
    }

    var attempts = 0;
    function poll() {
      if (gen !== currentGeneration || currentPath() !== TARGET_PATH) {
        finishFailure(gen);
        return;
      }
      if (!isNodeConnected(select) || !isNodeConnected(trigger)) {
        finishFailure(gen);
        return;
      }

      attempts++;
      var now = getVisibleDropdowns();
      var found = null;
      for (var i = 0; i < now.length; i++) {
        if (before.indexOf(now[i]) < 0) { found = now[i]; break; }
      }
      // 既存のリストが再利用されることもある。1つしか見えていないならそれで確定
      if (!found && now.length === 1) found = now[0];

      if (found) {
        onDropdownReady(gen, select, trigger, found);
        return;
      }
      if (attempts < DROPDOWN_MAX_ATTEMPTS) {
        addTimeout(poll, 50);
        return;
      }
      if (hydrationRetryCount < HYDRATION_RETRY_MAX - 1) {
        // 初期水和前のクリックは例外なしで無視されることがある。同じ画面・同じ世代で
        // 有限回だけ待って再試行し、利用者操作や常駐pollにはしない。
        hydrationRetryCount++;
        running = false;
        triedOnThisScreen = false;
        addTimeout(function () {
          if (gen === currentGeneration && currentPath() === TARGET_PATH) D.vehicleKinds.apply();
        }, HYDRATION_RETRY_DELAY_MS);
      } else {
        // 一時的な水和遅延は想定内。有限回すべて失敗した場合だけ警告する。
        log('車種情報: 選択肢が開かなかったため何もしません', true);
        finishFailure(gen);
      }
    }

    addTimeout(poll, 50);
  }

  D.vehicleKinds = {
    apply: function () {
      var path = currentPath();
      if (lastPath !== path) {
        lastPath = path;
        triedOnThisScreen = false;
        currentGeneration++;
        clearPendingTimeouts();
        running = false;
        autoSelectedName = null;
        hydrationRetryCount = 0;
        clearAutoSelectionGuard();
      }
      if (path !== TARGET_PATH) return;
      if (triedOnThisScreen || running) return;
      if (typeof document === 'undefined' || !document.body) return;

      // すでに結果が出ているなら用は無い
      if (alreadySearched()) {
        triedOnThisScreen = true;
        return;
      }

      var select = getAreaSelect();
      // まだ描画されていないだけかもしれない。次の変化で改めて試す
      if (!select) return;

      if (hasSelectedValue(select)) {
        // この世代で拡張自身が選んだ値だけは、直前の検索失敗から再試行する。
        // 利用者が選んだ値や別の値は従来どおり一切自動検索しない。
        if (autoSelectedName && ownsAutoSelection(select, currentGeneration, autoSelectedName)) {
          var retryGen = currentGeneration;
          running = true;
          triedOnThisScreen = true;
          addTimeout(function () {
            if (retryGen !== currentGeneration || currentPath() !== TARGET_PATH || !isNodeConnected(select)) {
              finishFailure(retryGen);
              return;
            }
            if (!ownsAutoSelection(select, retryGen, autoSelectedName)) {
              finishFailure(retryGen);
              return;
            }
            var retryButton = getSearchButton();
            if (!retryButton || !isNodeConnected(retryButton) || !safeClick(retryButton, '検索ボタン')) {
              finishFailure(retryGen, true);
              return;
            }
            log('車種情報: エリア「' + autoSelectedName + '」の検索を再試行しました');
            finishSuccess(retryGen);
          }, AFTER_PICK_MS);
          return;
        }
        triedOnThisScreen = true;
        return;
      }

      // 利用者が自分で選択肢を開いている最中に割り込まない
      if (getVisibleDropdowns().length > 0) return;

      triedOnThisScreen = true;
      running = true;
      openAndPick(currentGeneration, select);
    },

    _reset: function () {
      lastPath = null;
      triedOnThisScreen = false;
      running = false;
      currentGeneration++;
      autoSelectedName = null;
      hydrationRetryCount = 0;
      clearAutoSelectionGuard();
      clearPendingTimeouts();
    },
    _state: function () {
      return { lastPath: lastPath, tried: triedOnThisScreen, running: running, generation: currentGeneration };
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 通信ステータスモジュール
 * 通信監視、読み込み中マスク表示、エラー・セッション切れ通知を担当
 *
 * ---------------------------------------------------------------------------
 * **拡張版（β）・リモート配信版での動作方式:**
 *
 * 拡張の content script / user script は隔離ワールド（ISOLATED / USER_SCRIPT）で動くため、
 * このモジュールが直接ポータル本体（MAIN ワールド）の fetch / XHR を捕捉することはできない。
 * 代わりに、MAIN ワールドに注入された傍受スクリプト（net-status-main.js）が
 * fetch / XHR をラップして DOM カスタムイベント（`dbsext:main-fetch-start` /
 * `dbsext:main-fetch-end`）を発火し、このモジュールはそれを購読する。
 *
 * ブックマークレット版（α）はページの MAIN ワールドで動くため、
 * 従来どおり fetch / XHR を直接ラップして機能する。
 *
 * 出典: 独立監査 T-20260808-AUDIT 指摘5 / T-20260809-REMOTE-AUDIT R-07。HANDOFF.md にも記録済み。
 * ---------------------------------------------------------------------------
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var LOADING_DELAY_MS = 250;
  var MIN_VISIBLE_MS = 300;
  var HARD_MAX_BUSY_MS = 15000;
  var OVERLAY_ATTR = 'data-dbsext-loading-mask';
  var TOP_INDICATOR_ATTR = 'data-dbsext-top-indicator';
  var BANNER_ATTR = 'data-dbsext-error-banner';
  var HOST_ATTR = 'data-dbsext-net-status';
  var NAV_OVERLAY_ATTR = 'data-dbsext-navigation-loading';
  var BEFORE_NAV_READY_EVENT = 'dbsext:before-navigation-ready';
  var NAV_STORAGE_KEY = 'dbsext:navigation-loading-v2';
  var NAV_PENDING_KEY = 'dbsext:navigation-pending-v2';
  var NAV_MIN_VISIBLE_MS = 2000;

  var activeRequests = 0;
  var readinessMap = {};
  var silentDepth = 0;
  var delayTimer = null;
  var elapsedTimer = null;
  var minVisibleTimer = null;
  var watchdogTimer = null;
  var requestStartTime = 0;
  var uiVisibleStartTime = 0;
  var busyEpisodeStartTime = 0;
  var isMaskVisible = false;
  var mainWorldListening = false;
  var navigationObserver = null;
  var navigationTimer = null;
  var navigationPending = false;
  var navigationVisibleStartTime = 0;
  var navigationMinVisibleTimer = null;
  var navigationPollTimer = null;
  var navigationFinalizeTimer = null;

  function onNavigationStart() {
    navigationPending = true;
    try { sessionStorage.setItem(NAV_PENDING_KEY, '1'); } catch (e) {}
  }

  function onNavigationComplete() {
    navigationPending = false;
    try { sessionStorage.removeItem(NAV_PENDING_KEY); } catch (e) {}
  }

  function navigationTargetReady() {
    if (typeof document === 'undefined' || typeof location === 'undefined') return false;
    if (!navigationPending) return false;
    var params;
    try { params = new URLSearchParams(location.search); } catch (e) { return false; }
    var expected = null;
    if (/^\/vehicles\/?$/.test(location.pathname)) expected = '1000';
    else if (/^\/notifications\/messages\/?$/.test(location.pathname)) expected = '500';
    else return document.readyState === 'complete';
    if (params.get('page-size') !== expected) return false;
    return !!document.querySelector('table.el-table__body tbody tr');
  }

  function finalizeNavigationOverlayRemoval() {
    navigationFinalizeTimer = null;
    if (navigationObserver) { navigationObserver.disconnect(); navigationObserver = null; }
    if (navigationPollTimer) { clearTimeout(navigationPollTimer); navigationPollTimer = null; }
    if (navigationTimer) { clearTimeout(navigationTimer); navigationTimer = null; }
    onNavigationComplete();
    if (typeof document !== 'undefined') {
      var nodes = document.querySelectorAll('[' + NAV_OVERLAY_ATTR + ']');
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i]); // dbsext:own-ui
      }
      // document_startで先にマスクしたMAIN worldにも準備完了を知らせる。
      try { document.dispatchEvent(new CustomEvent('dbsext:navigation-ready')); } catch (e) {}
    }
    try { sessionStorage.removeItem(NAV_STORAGE_KEY); } catch (e) {}
  }

  function removeNavigationOverlay() {
    if (navigationVisibleStartTime && Date.now() - navigationVisibleStartTime < NAV_MIN_VISIBLE_MS) {
      if (!navigationMinVisibleTimer) {
        navigationMinVisibleTimer = setTimeout(function () {
          navigationMinVisibleTimer = null;
          // readinessを検出した時点ではnavigationPendingはまだtrueのまま。
          // ここでpending解除を待つと循環条件になり、後続DOM変化がない画面では
          // 20秒ウォッチドッグまでオーバーレイが残るため、準備状態を再判定する。
          checkNavigationReady();
        }, NAV_MIN_VISIBLE_MS - (Date.now() - navigationVisibleStartTime));
      }
      return;
    }
    if (navigationFinalizeTimer) return;
    // 遷移先DOMが完成し、マスクを外す直前の最終調整点。
    // URLだけ先に変わる画面でも、この時点なら表と折りたたみDOMが揃っている。
    if (typeof document !== 'undefined') {
      try { document.dispatchEvent(new CustomEvent(BEFORE_NAV_READY_EVENT)); } catch (e) {}
    }
    // Element Plus/Vueはheader.click()後のclass反映をmicrotaskで行う。
    // 次のtimer taskまでマスクを残し、折りたたみ反映前の一瞬を見せない。
    navigationFinalizeTimer = setTimeout(finalizeNavigationOverlayRemoval, 0);
  }

  function checkNavigationReady() {
    if (navigationTargetReady()) removeNavigationOverlay();
  }

  function pollNavigationReady() {
    navigationPollTimer = null;
    if (!navigationPending) return;
    checkNavigationReady();
    if (navigationPending) navigationPollTimer = setTimeout(pollNavigationReady, 100);
  }

  function showNavigationOverlay(persist) {
    if (typeof document === 'undefined') return;
    // core再適用のたびに最小表示時間をリセットしない。遷移1回につき開始は1回。
    if (!navigationPending) onNavigationStart();
    if (!navigationVisibleStartTime) navigationVisibleStartTime = Date.now();
    if (persist) {
      try { sessionStorage.setItem(NAV_STORAGE_KEY, String(Date.now())); } catch (e) {}
    }
    var root = document.documentElement || document.body;
    if (!root) return;
    if (!document.querySelector('[' + NAV_OVERLAY_ATTR + ']')) {
      var overlay = document.createElement('div');
      overlay.setAttribute(NAV_OVERLAY_ATTR, '1');
      overlay.setAttribute(HOST_ATTR, '1');
      overlay.textContent = '読み込み中…';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(235,238,242,.96);color:#334155;font:600 18px sans-serif;pointer-events:auto;';
      root.appendChild(overlay);
    }
    if (D.platform && D.platform.isUserScript) {
      // USER_SCRIPT worldのDOM参照はobserve()でNode型不一致になる実機がある。
      // MAIN worldの早期マスクと併用し、ここでは有限タイマー内のpollで準備判定する。
      if (!navigationPollTimer) navigationPollTimer = setTimeout(pollNavigationReady, 100);
    } else if (typeof MutationObserver !== 'undefined') {
      if (navigationObserver) { navigationObserver.disconnect(); }
      try {
        navigationObserver = new MutationObserver(checkNavigationReady);
        if (document && typeof document === 'object') {
          navigationObserver.observe(document, { childList: true, subtree: true });
        }
      } catch (e) {
        navigationObserver = null;
        if (D.core && typeof D.core.log === 'function') {
          D.core.log('navigationObserver の監視開始に失敗: ' + (e && e.message ? e.message : e), true);
        }
      }
    }
    if (!navigationTimer) navigationTimer = setTimeout(removeNavigationOverlay, 20000);
  }

  function restoreNavigationOverlay() {
    // すでに同じ遷移の監視中なら、core再適用で時計・overlayを作り直さない。
    if (navigationPending && navigationPollTimer) return;
    try {
      if (sessionStorage.getItem(NAV_PENDING_KEY) === '1') {
        navigationPending = true;
      }
    } catch (e) {}
    var started = 0;
    try { started = Number(sessionStorage.getItem(NAV_STORAGE_KEY) || 0); } catch (e) {}
    if (started && Date.now() - started < 30000) {
      showNavigationOverlay(false);
      // 新ページで navigationPending=true なら、checkNavigationReady() を開始する
      if (navigationPending) {
        setTimeout(checkNavigationReady, 400);
      }
    }
    else if (started) removeNavigationOverlay();
  }

  function getReadinessDepth() {
    var count = 0;
    for (var k in readinessMap) {
      if (Object.prototype.hasOwnProperty.call(readinessMap, k)) count++;
    }
    return count;
  }

  function isBusy() {
    return activeRequests > 0 || getReadinessDepth() > 0;
  }

  function clearWatchdog() {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function forceResetBusy(reason) {
    activeRequests = 0;
    readinessMap = {};
    busyEpisodeStartTime = 0;
    uiVisibleStartTime = 0;
    clearWatchdog();
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    if (minVisibleTimer) { clearTimeout(minVisibleTimer); minVisibleTimer = null; }
    if (D && D.core && typeof D.core.log === 'function') {
      D.core.log('netStatus ハード上限リセット: ' + reason, true);
    }
    hideLoadingUI();
  }

  function updateLoadingText(elapsedSec) {
    var text = '読み込み中…';
    if (elapsedSec >= 1) {
      text = '読み込み中… ' + elapsedSec + '秒';
    }

    if (typeof document === 'undefined') return;

    var texts = document.querySelectorAll('[' + HOST_ATTR + '] .dbsext-loading-text');
    for (var i = 0; i < texts.length; i++) {
      texts[i].textContent = text;
    }
  }

  function scheduleElapsedTimer() {
    if (elapsedTimer) {
      clearTimeout(elapsedTimer);
      elapsedTimer = null;
    }
    elapsedTimer = setTimeout(function () {
      elapsedTimer = null;
      if (isBusy() && isMaskVisible) {
        var elapsedSec = Math.floor((Date.now() - requestStartTime) / 1000);
        updateLoadingText(elapsedSec);
        scheduleElapsedTimer();
      }
    }, 500);
  }

  function createTableOverlay() {
    var overlay = document.createElement('div');
    overlay.setAttribute(OVERLAY_ATTR, '1');
    overlay.setAttribute(HOST_ATTR, '1');
    overlay.style.cssText = [
      'position: absolute',
      'top: 0',
      'left: 0',
      'width: 100%',
      'height: 100%',
      'min-height: 80px',
      'background-color: rgba(255, 255, 255, 0.75)',
      'z-index: 2000',
      'display: flex',
      'flex-direction: column',
      'align-items: center',
      'justify-content: center',
      'pointer-events: auto'
    ].join(';');

    var content = document.createElement('div');
    content.style.cssText = [
      'background: rgba(0, 0, 0, 0.75)',
      'color: #ffffff',
      'padding: 8px 16px',
      'border-radius: 4px',
      'font-size: 13px',
      'font-weight: bold',
      'display: flex',
      'align-items: center',
      'gap: 8px',
      'box-shadow: 0 2px 8px rgba(0,0,0,0.2)'
    ].join(';');

    var textSpan = document.createElement('span');
    textSpan.className = 'dbsext-loading-text';
    textSpan.textContent = '読み込み中…';

    content.appendChild(textSpan);
    overlay.appendChild(content);
    return overlay;
  }

  function createTopIndicator() {
    var indicator = document.createElement('div');
    indicator.setAttribute(TOP_INDICATOR_ATTR, '1');
    indicator.setAttribute(HOST_ATTR, '1');
    indicator.style.cssText = [
      'position: fixed',
      'top: 12px',
      'right: 12px',
      'z-index: 2147483000',
      'background: rgba(0, 0, 0, 0.75)',
      'color: #ffffff',
      'padding: 6px 12px',
      'border-radius: 4px',
      'font-size: 12px',
      'font-weight: bold',
      'box-shadow: 0 2px 8px rgba(0,0,0,0.2)',
      'pointer-events: none'
    ].join(';');

    var textSpan = document.createElement('span');
    textSpan.className = 'dbsext-loading-text';
    textSpan.textContent = '読み込み中…';

    indicator.appendChild(textSpan);
    return indicator;
  }

  function renderMask() {
    if (typeof document === 'undefined' || !document.body) return;

    var tables = document.querySelectorAll('.el-table');
    if (tables && tables.length > 0) {
      for (var i = 0; i < tables.length; i++) {
        var table = tables[i];
        if (!table.querySelector('[' + OVERLAY_ATTR + ']')) {
          var position = (typeof window !== 'undefined' && window.getComputedStyle) ? window.getComputedStyle(table).position : table.style.position;
          if (position !== 'relative' && position !== 'absolute' && position !== 'fixed') {
            table.style.position = 'relative';
          }
          table.appendChild(createTableOverlay());
        }
      }
    } else {
      if (!document.querySelector('[' + TOP_INDICATOR_ATTR + ']')) {
        document.body.appendChild(createTopIndicator());
      }
    }
  }

  function showLoadingUI() {
    isMaskVisible = true;
    renderMask();
    var elapsedSec = Math.floor((Date.now() - requestStartTime) / 1000);
    updateLoadingText(elapsedSec);
  }

  function hideLoadingUI() {
    isMaskVisible = false;
    if (delayTimer) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    if (elapsedTimer) {
      clearTimeout(elapsedTimer);
      elapsedTimer = null;
    }
    if (minVisibleTimer) {
      clearTimeout(minVisibleTimer);
      minVisibleTimer = null;
    }

    if (typeof document === 'undefined' || !document.body) return;

    var overlays = document.querySelectorAll('[' + OVERLAY_ATTR + ']');
    for (var i = 0; i < overlays.length; i++) {
      if (overlays[i].parentNode) {
        overlays[i].parentNode.removeChild(overlays[i]); // dbsext:own-ui
      }
    }

    var indicators = document.querySelectorAll('[' + TOP_INDICATOR_ATTR + ']');
    for (var j = 0; j < indicators.length; j++) {
      if (indicators[j].parentNode) {
        indicators[j].parentNode.removeChild(indicators[j]); // dbsext:own-ui
      }
    }
  }

  function reconcileBusy() {
    if (isBusy()) {
      if (busyEpisodeStartTime === 0) {
        busyEpisodeStartTime = Date.now();
        clearWatchdog();
        watchdogTimer = setTimeout(function () {
          forceResetBusy('busy状態が15秒を超えたため強制作消しました');
        }, HARD_MAX_BUSY_MS);
      }

      if (minVisibleTimer) {
        clearTimeout(minVisibleTimer);
        minVisibleTimer = null;
      }

      if (!isMaskVisible && !delayTimer) {
        requestStartTime = Date.now();
        delayTimer = setTimeout(function () {
          delayTimer = null;
          if (isBusy()) {
            uiVisibleStartTime = Date.now();
            showLoadingUI();
            scheduleElapsedTimer();
          }
        }, LOADING_DELAY_MS);
      }
    } else {
      if (delayTimer) {
        clearTimeout(delayTimer);
        delayTimer = null;
      }

      if (isMaskVisible) {
        var elapsed = Date.now() - uiVisibleStartTime;
        if (elapsed < MIN_VISIBLE_MS) {
          if (!minVisibleTimer) {
            minVisibleTimer = setTimeout(function () {
              minVisibleTimer = null;
              if (!isBusy()) {
                busyEpisodeStartTime = 0;
                clearWatchdog();
                hideLoadingUI();
              }
            }, MIN_VISIBLE_MS - elapsed);
          }
        } else {
          busyEpisodeStartTime = 0;
          clearWatchdog();
          hideLoadingUI();
        }
      } else {
        busyEpisodeStartTime = 0;
        clearWatchdog();
      }
    }
  }

  function onRequestStart() {
    activeRequests++;
    reconcileBusy();
  }

  function onRequestEnd() {
    activeRequests = Math.max(0, activeRequests - 1);
    reconcileBusy();
  }

  function beginReadiness(key) {
    if (typeof key !== 'string' || !key) return;
    readinessMap[key] = true;
    reconcileBusy();
  }

  function endReadiness(key) {
    if (typeof key !== 'string' || !key) return;
    delete readinessMap[key];
    reconcileBusy();
  }

  function showBanner(message, isAuthError) {
    if (typeof document === 'undefined' || !document.body) return;

    // 既存バナーがあれば更新（同時に1枚まで）
    var existing = document.querySelector('[' + BANNER_ATTR + ']');
    if (existing) {
      var msgSpan = existing.querySelector('.dbsext-banner-text');
      if (msgSpan) msgSpan.textContent = message;
      existing.style.backgroundColor = isAuthError ? '#c0392b' : '#d9534f';
      return;
    }

    var banner = document.createElement('div');
    banner.setAttribute(BANNER_ATTR, '1');
    banner.setAttribute(HOST_ATTR, '1');
    banner.style.cssText = [
      'position: fixed',
      'top: 12px',
      'left: 50%',
      'transform: translateX(-50%)',
      'z-index: 2147483001',
      'background-color: ' + (isAuthError ? '#c0392b' : '#d9534f'),
      'color: #ffffff',
      'padding: 8px 16px',
      'border-radius: 6px',
      'font-size: 13px',
      'font-weight: bold',
      'box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25)',
      'display: flex',
      'align-items: center',
      'gap: 12px'
    ].join(';');

    var textSpan = document.createElement('span');
    textSpan.className = 'dbsext-banner-text';
    textSpan.textContent = message;
    banner.appendChild(textSpan);

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = [
      'background: none',
      'border: none',
      'color: #ffffff',
      'font-size: 14px',
      'font-weight: bold',
      'cursor: pointer',
      'padding: 0 4px',
      'line-height: 1'
    ].join(';');
    closeBtn.addEventListener('click', function () {
      if (banner.parentNode) {
        banner.parentNode.removeChild(banner); // dbsext:own-ui
      }
    });
    banner.appendChild(closeBtn);

    document.body.appendChild(banner);
  }

  function handleResponseStatus(status) {
    if (status === 401 || status === 403) {
      showBanner('ログインが切れました。再度ログインしてください', true);
    } else if (status >= 400) {
      showBanner('通信に失敗しました（HTTP ' + status + '）。再読込してください', false);
    }
  }

  function handleGenericError() {
    showBanner('通信に失敗しました。再読込してください', false);
  }

  /**
   * 中断されただけの通信か。
   *
   * ポータルは「同じエンドポイントへ新しい要求が来たら古い方を中断する」作りになっており、
   * 画面を操作しているだけで AbortError が日常的に発生する。**これは異常ではない。**
   * 利用者が中断した場合（画面遷移など）も同じ。**どちらも警告を出してはいけない。**
   */
  function isAbortError(err) {
    if (!err) return false;
    if (err.name === 'AbortError') return true;
    // 環境によっては DOMException の code だけが手がかりになる
    return err.code === 20;
  }

  function isPortalUrl(input) {
    var url = '';
    try {
      if (typeof input === 'string') url = input;
      else if (input && typeof input.url === 'string') url = input.url;
      else if (input && typeof input.href === 'string') url = input.href;
    } catch (e) {}
    // XHR send() without a captured open() URL is retained as portal traffic for
    // compatibility with old/mocked implementations. Explicit external URLs are excluded.
    if (!url) return true;
    return url.indexOf('https://mg.docomo-cycle.jp/') === 0 ||
      (url.indexOf('/') === 0 && url.indexOf('//') !== 0);
  }

  function wrapFetch() {
    if (typeof window === 'undefined' || !window.fetch) return;
    if (window.fetch.__dbsext_wrapped) return;

    var origFetch = window.fetch;
    var newFetch = function (input, init) {
      var isSilent = silentDepth > 0 || !isPortalUrl(input);
      if (!isSilent) {
        onRequestStart();
      }

      var promise;
      try {
        promise = origFetch.apply(this, arguments);
      } catch (err) {
        if (!isSilent) {
          onRequestEnd();
          handleGenericError();
        }
        throw err;
      }

      return promise.then(
        function (res) {
          if (!isSilent) {
            onRequestEnd();
            if (res && !res.ok) {
              handleResponseStatus(res.status);
            }
          }
          return res;
        },
        function (err) {
          if (!isSilent) {
            onRequestEnd();
            // **中断は失敗ではない。**
            // ポータルは同じエンドポイントへの重複リクエストを意図的に中断する
            // （実測: AbortError「Request aborted as another request to the same
            //   endpoint was initiated.」が /api/auth/me や /api/areas で常時発生）。
            // これを失敗として扱うと、通信が正常でも
            // **「通信に失敗しました」が出っぱなしになる**（現場から報告された不具合）。
            // XHR 側では abort を除外していたのに、fetch 側で同じ誤りを残していた。
            if (!isAbortError(err)) handleGenericError();
          }
          return Promise.reject(err);
        }
      );
    };

    newFetch.__dbsext_wrapped = true;
    window.fetch = newFetch;
  }

  function wrapXHR() {
    if (typeof XMLHttpRequest === 'undefined' || !XMLHttpRequest.prototype || !XMLHttpRequest.prototype.send) return;
    if (XMLHttpRequest.prototype.send.__dbsext_wrapped) return;

    var origSend = XMLHttpRequest.prototype.send;
    var newSend = function () {
      var xhr = this;
      var isSilent = silentDepth > 0 || !isPortalUrl(xhr.__dbsext_request_url);

      if (!isSilent) {
        onRequestStart();
        // 通信そのものが失敗した場合（回線断・タイムアウト）。
        // **`status === 0` で判定してはいけない。** abort も 0 になるため、
        // ポータルが遷移時にリクエストを中断しただけで
        // 「通信に失敗しました」と出てしまう。`error` / `timeout` だけを拾う。
        var failed = false;
        var onFail = function () { failed = true; };
        xhr.addEventListener('error', onFail);
        xhr.addEventListener('timeout', onFail);

        var onEnd = function () {
          xhr.removeEventListener('loadend', onEnd);
          xhr.removeEventListener('error', onFail);
          xhr.removeEventListener('timeout', onFail);
          onRequestEnd();
          var status = xhr.status;
          if (status === 401 || status === 403) {
            showBanner('ログインが切れました。再度ログインしてください', true);
          } else if (status >= 400) {
            showBanner('通信に失敗しました（HTTP ' + status + '）。再読込してください', false);
          } else if (failed) {
            handleGenericError();
          }
        };
        xhr.addEventListener('loadend', onEnd);

        // **send() が同期的に例外を投げる場合がある**（InvalidStateError など）。
        // そのとき loadend は一度も来ないため、ここで戻さないと
        // カウンタが増えたまま戻らず、**マスクが永久に出っぱなしになる**。
        try {
          return origSend.apply(this, arguments);
        } catch (err) {
          xhr.removeEventListener('loadend', onEnd);
          onRequestEnd();
          handleGenericError();
          throw err;   // ポータルの挙動を変えないよう、例外はそのまま通す
        }
      }

      return origSend.apply(this, arguments);
    };

    newSend.__dbsext_wrapped = true;
    XMLHttpRequest.prototype.send = newSend;

    if (XMLHttpRequest.prototype.open && !XMLHttpRequest.prototype.open.__dbsext_wrapped) {
      var origOpen = XMLHttpRequest.prototype.open;
      var newOpen = function (method, url) {
        try { this.__dbsext_request_url = String(url || ''); } catch (e) {}
        return origOpen.apply(this, arguments);
      };
      newOpen.__dbsext_wrapped = true;
      XMLHttpRequest.prototype.open = newOpen;
    }
  }

  function queryMainWorldSnapshot() {
    if (typeof document === 'undefined') return;
    try {
      var queryEvt = new CustomEvent('dbsext:main-fetch-query');
      document.dispatchEvent(queryEvt);
    } catch (e) {}
  }

  /**
   * MAIN ワールドの傍受スクリプト（net-status-main.js）が発火する
   * DOM カスタムイベントを購読する。
   * 拡張版（β）およびリモート配信版で使われる。
   */
  function listenToMainWorldEvents() {
    if (mainWorldListening) return;
    if (typeof document === 'undefined') return;
    mainWorldListening = true;

    document.addEventListener('dbsext:main-fetch-start', function (e) {
      var detail = (e && e.detail) || {};
      var count = detail.activeRequests;
      if (typeof count === 'number' && isFinite(count) && count >= 0 && Math.floor(count) === count) {
        activeRequests = count;
        reconcileBusy();
      } else {
        onRequestStart();
      }
    });

    document.addEventListener('dbsext:main-fetch-end', function (e) {
      var detail = (e && e.detail) || {};
      var count = detail.activeRequests;
      if (typeof count === 'number' && isFinite(count) && count >= 0 && Math.floor(count) === count) {
        activeRequests = count;
        reconcileBusy();
      } else {
        onRequestEnd();
      }
      var status = detail.status;
      if (status === 401 || status === 403) {
        showBanner('ログインが切れました。再度ログインしてください', true);
      } else if (status >= 400) {
        showBanner('通信に失敗しました（HTTP ' + status + '）。再読込してください', false);
      } else if (detail.error) {
        // 旧版MAIN傍受スクリプトは、画面遷移や重複GETの正常中断も
        // status=0/error=true としか通知しない。原因を識別できない汎用エラーは
        // 赤バナーにせず、判定可能なHTTPステータスだけを通知する。
      }
    });

    document.addEventListener('dbsext:main-fetch-snapshot', function (e) {
      var detail = (e && e.detail) || {};
      var count = detail.activeRequests;
      if (typeof count === 'number' && isFinite(count) && count >= 0 && Math.floor(count) === count) {
        activeRequests = count;
        reconcileBusy();
      }
    });

    queryMainWorldSnapshot();
  }

  D.netStatus = {
    LOADING_DELAY_MS: LOADING_DELAY_MS,

    beginReadiness: beginReadiness,
    endReadiness: endReadiness,

    apply: function () {
      // 拡張版（β）またはリモート配信版: MAIN ワールドからの DOM イベントを購読
      if (D.platform && (D.platform.kind === 'extension' || D.platform.isUserScript)) {
        listenToMainWorldEvents();
      } else {
        // ブックマークレット版（α）: fetch / XHR を直接ラップ
        wrapFetch();
        wrapXHR();
      }

      if (isMaskVisible && isBusy()) {
        renderMask();
      }
      restoreNavigationOverlay();
    },

    beginNavigation: function () {
      showNavigationOverlay(true);
    },

    silent: function (fn) {
      if (typeof fn !== 'function') return;
      silentDepth++;
      try {
        return fn();
      } finally {
        silentDepth--;
      }
    },

    _getActiveRequests: function () {
      return activeRequests;
    },
    _getReadinessDepth: getReadinessDepth,
    _isMaskVisible: function () {
      return isMaskVisible;
    },
    _forceResetBusy: forceResetBusy,
    _queryMainWorldSnapshot: queryMainWorldSnapshot
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT スキンモジュール
 * 赤色ベースの標準ポータルテーマを拡張適用中の青色テーマへ変更し、
 * コントラスト改善（案A）、日本語フォント明示（案B）、サイドバー縮小（案C）、
 * 行の視認性向上（案E）、先頭列固定（案3）のCSSを document.head の1枚の <style> に集約する。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  /**
   * WCAG 2.1 AA コントラスト比検証用の宣言表
   * テスト（test_skin_contrast.js）で機械照合する
   */
  /**
   * 表の見た目の値。**表に関する色・寸法はここだけで決める。**
   *
   * 以前は家族ごと（ポータル表 / ビーコン一覧 / 問題申告一覧）にCSSを書いていたため、
   * 同じ「自前表」なのに見た目が食い違っていた（2026-08-10 実測）:
   *   見出し背景 #d9d9d9(灰) vs accent(青) / 文字 14px vs 13px / z-index 3 vs 2 …
   * 片方を直してももう片方へ伝播しないので、値を1箇所へ集約した。
   *
   * 値の選び方: **すでに根拠のある方**を採った。
   *   headerBg/headerFg … WCAG AA 8.91 を実測済み（CONTRAST_PAIRS）。青×白ではなくこちら
   *   headerPadY 4px    … 見出しが 89px まで伸びて「一度に見える行数が減る」と指摘された分
   *   fontSize 14px     … Element Plus の既定。ポータル表の見た目を動かさずに済む
   */
  function tableTokens(accent) {
    return {
      accent: accent,
      headerBg: '#d9d9d9',
      headerFg: '#000000',
      cellFg: '#000000',
      rowOdd: '#ffffff',
      rowEven: '#f7f9fc',
      rowHover: '#e8f1fb',
      border: '#c8ccd4',
      fontSize: '14px',
      headerPadY: '4px',
      cellPadY: '6px',
      padX: '12px',
      linkFg: '#2563eb',
      emptyFg: '#000000',
      // 先頭列固定の重なり順。操作列のボタン等に負けず、
      // ビーコンのネイティブモーダル(1400番台)より十分低い値
      zHeaderCol: 20,
      zBodyCol: 15,
      zStickyHeader: 10
    };
  }

  var CONTRAST_PAIRS = (function () {
    var t = tableTokens('#0b5cab');
    return [
      { name: '表ヘッダ', fg: t.headerFg, bg: t.headerBg },
      { name: 'データなし', fg: t.emptyFg, bg: t.rowOdd },
      { name: '見出し（画面タイトル）', fg: t.cellFg, bg: t.rowOdd },
      { name: '表セル', fg: t.cellFg, bg: t.rowOdd }
    ];
  })();

  /**
   * 全家族に共通の表スタイル。
   *
   * 目印 `data-dbsext-table` は3家族すべての `<table>` に付く。
   *   "portal" … ポータルが描画した表（ヘッダ表とボディ表の2枚）
   *   "custom" … 拡張が描画した表（ビーコン一覧 / 問題申告一覧）
   *
   * **家族による違いは、この関数の中で属性値によって分岐させる。**
   * 別ブロックに切り出すと、また食い違いが始まる。
   */
  function tableCss(t) {
    return [
      '/* === 表の共通スタイル（全家族） ================================== */',
      '[data-dbsext-table] {',
      '  font-size: ' + t.fontSize + ' !important;',
      '  font-variant-numeric: tabular-nums !important;',
      '}',
      '',
      '/* 見出し: 固定 ＋ コントラスト（WCAG AA 8.91）＋ 高さを詰める。',
      '   自前のソート矢印と絞り込み欄を足すと見出しが高くなる。実機では 89px まで',
      '   伸びて「不必要に広い」と指摘された。表は縦にも長いので、',
      '   **見出しが高いほど一度に見える行数が減る**。 */',
      '[data-dbsext-table] th {',
      '  position: sticky !important;',
      '  top: 0 !important;',
      '  z-index: ' + t.zStickyHeader + ' !important;',
      '  color: ' + t.headerFg + ' !important;',
      '  background-color: ' + t.headerBg + ' !important;',
      '  font-weight: 600 !important;',
      '  padding-top: ' + t.headerPadY + ' !important;',
      '  padding-bottom: ' + t.headerPadY + ' !important;',
      '  line-height: 1.3 !important;',
      '  vertical-align: top !important;',
      '  text-align: left !important;',
      '  border-bottom: 1px solid ' + t.border + ' !important;',
      '  border-color: ' + t.border + ' !important;',
      '}',
      '[data-dbsext-table] th .cell {',
      '  line-height: 1.3 !important;',
      '  padding-top: 0 !important;',
      '  padding-bottom: 0 !important;',
      '}',
      '',
      '/* 横余白は家族で違う。**ポータル表には足さない。**',
      '   ポータルの th/td は内側に `.cell` を持ち、そちらが横余白を持っている。',
      '   ここで足すと二重になり、ただでさえ横に長い表がさらに広がる。 */',
      '[data-dbsext-table="custom"] th,',
      '[data-dbsext-table="custom"] td {',
      '  padding-left: ' + t.padX + ' !important;',
      '  padding-right: ' + t.padX + ' !important;',
      '}',
      '[data-dbsext-table="custom"] {',
      '  width: 100% !important;',
      '  border-collapse: collapse !important;',
      '  background-color: ' + t.rowOdd + ' !important;',
      '}',
      '[data-dbsext-table="custom"] td {',
      '  padding-top: ' + t.cellPadY + ' !important;',
      '  padding-bottom: ' + t.cellPadY + ' !important;',
      '  color: ' + t.cellFg + ' !important;',
      '  border: 1px solid ' + t.border + ' !important;',
      '}',
      '[data-dbsext-table="portal"] td {',
      '  border-bottom: 1px solid ' + t.border + ' !important;',
      '  border-color: ' + t.border + ' !important;',
      '}',
      '',
      '/* ゼブラとホバー（案E）。全家族で同じ配色にする */',
      '[data-dbsext-table] tbody tr:nth-child(odd) td {',
      '  background-color: ' + t.rowOdd + ' !important;',
      '}',
      '[data-dbsext-table] tbody tr:nth-child(even) td {',
      '  background-color: ' + t.rowEven + ' !important;',
      '}',
      '[data-dbsext-table] tbody tr:hover td,',
      '[data-dbsext-table] tbody tr.hover-row td {',
      '  background-color: ' + t.rowHover + ' !important;',
      '}',
      '',
      '/* --- 先頭列の固定（案3） ------------------------------------------',
      '   z-index は意図して高めにしてある（2026-08-10）。',
      '   車両情報以外の表（操作列を隠す機能が無く、常に幅広い操作ボタン列が並ぶ）で、',
      '   横スクロール中に先頭列が操作列の裏へ回り込んで見えなくなる報告があった。',
      '   `position: static` な通常セルは本来スタッキング文脈を作らないはずだが、',
      '   操作列のボタン/ドロップダウンがEP側で独自の position+z-index を持つ場合に',
      '   先頭列が負ける。表内で確実に勝つ値まで引き上げてある。',
      '',
      '   **固定する列数は家族で違う。** ポータル表は先頭がチェックボックス列(44px)で、',
      '   識別番号は2列目にある。自前表にチェックボックス列は無いので1列だけ固定する。 */',
      '[data-dbsext-table] th:first-child {',
      '  position: sticky !important;',
      '  left: 0 !important;',
      '  z-index: ' + t.zHeaderCol + ' !important;',
      '  background-color: ' + t.headerBg + ' !important;',
      '}',
      '[data-dbsext-table] td:first-child {',
      '  position: sticky !important;',
      '  left: 0 !important;',
      '  z-index: ' + t.zBodyCol + ' !important;',
      '}',
      '.dbsext-has-selection [data-dbsext-table="portal"] th:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] th:nth-child(2) {',
      '  position: sticky !important;',
      '  left: 44px !important;',
      '  z-index: ' + t.zHeaderCol + ' !important;',
      '  background-color: ' + t.headerBg + ' !important;',
      '  box-shadow: 2px 0 4px -2px rgba(0,0,0,0.12);',
      '}',
      '.dbsext-has-selection [data-dbsext-table="portal"] td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] td:nth-child(2) {',
      '  position: sticky !important;',
      '  left: 44px !important;',
      '  z-index: ' + t.zBodyCol + ' !important;',
      '  box-shadow: 2px 0 4px -2px rgba(0,0,0,0.12);',
      '}',
      '[data-dbsext-table="custom"] td:first-child {',
      '  box-shadow: 2px 0 4px -2px rgba(0,0,0,0.12);',
      '}',
      '/* 固定セルは背景が透けると下の行が見えてしまうため、不透明を保つ */',
      '[data-dbsext-table] tbody tr:nth-child(odd) td:first-child,',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr:nth-child(odd) td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr:nth-child(odd) td:nth-child(2) {',
      '  background-color: ' + t.rowOdd + ' !important;',
      '}',
      '[data-dbsext-table] tbody tr:nth-child(even) td:first-child,',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr:nth-child(even) td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr:nth-child(even) td:nth-child(2) {',
      '  background-color: ' + t.rowEven + ' !important;',
      '}',
      '[data-dbsext-table] tbody tr:hover td:first-child,',
      '[data-dbsext-table] tbody tr.hover-row td:first-child,',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr:hover td:nth-child(2),',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr.hover-row td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr:hover td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr.hover-row td:nth-child(2) {',
      '  background-color: ' + t.rowHover + ' !important;',
      '}',
      '',
      '/* --- 右端列の固定（W2: 利用明細列の常時可視化） ------------------------ */',
      '[data-dbsext-table] th.dbsext-sticky-right {',
      '  position: sticky !important;',
      '  right: 0 !important;',
      '  z-index: ' + t.zHeaderCol + ' !important;',
      '  background-color: ' + t.headerBg + ' !important;',
      '  box-shadow: -2px 0 4px -2px rgba(0,0,0,0.12);',
      '}',
      '[data-dbsext-table] td.dbsext-sticky-right {',
      '  position: sticky !important;',
      '  right: 0 !important;',
      '  z-index: ' + t.zBodyCol + ' !important;',
      '  box-shadow: -2px 0 4px -2px rgba(0,0,0,0.12);',
      '}',
      '/* 固定セルは背景が透けると下の行が見えてしまうため、不透明を保つ */',
      '[data-dbsext-table] tbody tr:nth-child(odd) td.dbsext-sticky-right {',
      '  background-color: ' + t.rowOdd + ' !important;',
      '}',
      '[data-dbsext-table] tbody tr:nth-child(even) td.dbsext-sticky-right {',
      '  background-color: ' + t.rowEven + ' !important;',
      '}',
      '[data-dbsext-table] tbody tr:hover td.dbsext-sticky-right,',
      '[data-dbsext-table] tbody tr.hover-row td.dbsext-sticky-right {',
      '  background-color: ' + t.rowHover + ' !important;',
      '}',
      '',
      '/* ポータル標準の車両状態色を、車両識別番号セルだけに残す。',
      '   実機確認（2026-12-22）:',
      '     bg-green  = var(--color-green)  → rgb(198, 245, 169)',
      '     bg-yellow = var(--color-yellow) → rgb(255, 247, 143)',
      '     bg-red    = var(--color-red)    → rgb(255, 153, 135)',
      '     bg-brown  = var(--color-brown)  → fallback rgb(197, 149, 107)',
      '   行全体の着色はゼブラ表示と競合するため復元せず、sticky な第2列だけへ反映する。',
      '   **自前表に対応する概念が無いため、ここはポータル固有のままでよい。** */',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr.bg-green td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr.bg-green td:nth-child(2) {',
      '  background-color: var(--color-green, rgb(198, 245, 169)) !important;',
      '}',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr.bg-yellow td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr.bg-yellow td:nth-child(2) {',
      '  background-color: var(--color-yellow, rgb(255, 247, 143)) !important;',
      '}',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr.bg-brown td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr.bg-brown td:nth-child(2) {',
      '  background-color: var(--color-brown, rgb(197, 149, 107)) !important;',
      '}',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr.bg-red td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr.bg-red td:nth-child(2) {',
      '  background-color: var(--color-red, rgb(255, 153, 135)) !important;',
      '}',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr.bg-brown td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr.bg-brown td:nth-child(2) {',
      '  background-color: rgb(197, 149, 107) !important;',
      '}',
      '.dbsext-has-selection [data-dbsext-table="portal"] tbody tr.bg-red td:nth-child(2),',
      '[data-dbsext-has-selection] [data-dbsext-table="portal"] tbody tr.bg-red td:nth-child(2) {',
      '  background-color: rgb(255, 99, 71) !important;',
      '}',
      '',
      '/* === 見出しの操作UI（並べ替え・絞り込み）========================',
      '   ポータル表も自前表も**同じ見た目**にする。',
      '   以前は table-tools がインラインstyleで、自前表がCSSクラスで',
      '   別々に指定しており、同じ機能なのに見た目が違っていた。 */',
      '[data-dbsext-sort] {',
      '  display: inline-block !important;',
      '  margin-left: 4px !important;',
      '  font-size: 11px !important;',
      '  cursor: pointer !important;',
      '  user-select: none !important;',
      '  color: ' + t.headerFg + ' !important;',
      '}',
      '.dbsext-th-sort {',
      '  display: block !important;',
      '  width: 100% !important;',
      '  padding: 0 0 4px !important;',
      '  border: 0 !important;',
      '  background: transparent !important;',
      '  color: ' + t.headerFg + ' !important;',
      '  font: inherit !important;',
      '  font-weight: 600 !important;',
      '  text-align: left !important;',
      '  cursor: pointer !important;',
      '  white-space: nowrap !important;',
      '}',
      '.dbsext-th-filters {',
      '  display: flex !important;',
      '  gap: 3px !important;',
      '  margin-top: 2px !important;',
      '  line-height: 0 !important;',
      '}',
      '[data-dbsext-filter],',
      '[data-dbsext-filter-min],',
      '[data-dbsext-filter-max],',
      '[data-dbsext-filter-select] {',
      '  box-sizing: border-box !important;',
      '  width: 100% !important;',
      '  min-width: 0 !important;',
      '  height: 18px !important;',
      '  padding: 0 4px !important;',
      '  border: 1px solid ' + t.border + ' !important;',
      '  border-radius: 3px !important;',
      '  background-color: ' + t.rowOdd + ' !important;',
      '  color: ' + t.cellFg + ' !important;',
      '  font-size: 11px !important;',
      '  line-height: 16px !important;',
      '}',
      '[data-dbsext-filter-select] {',
      '  cursor: pointer !important;',
      '}',
      '.dbsext-cell-link {',
      '  border: 0 !important;',
      '  padding: 0 !important;',
      '  background: transparent !important;',
      '  color: ' + t.linkFg + ' !important;',
      '  font: inherit !important;',
      '  text-decoration: underline !important;',
      '  cursor: pointer !important;',
      '}',
      '.dbsext-table-empty {',
      '  padding: 20px 12px !important;',
      '  color: ' + t.emptyFg + ' !important;',
      '  text-align: center !important;',
      '  background-color: ' + t.rowOdd + ' !important;',
      '}',
      '/* 表を包むスクロール領域（自前表用）。ポータル表は table-wrap.js が担当 */',
      '[data-dbsext-table-scroll] {',
      '  overflow: auto !important;',
      '  max-width: 100% !important;',
      '  max-height: 70vh !important;',
      '}'
    ];
  }

  D.skin = {
    styleId: 'dbsext-skin',
    CONTRAST_PAIRS: CONTRAST_PAIRS,

    /**
     * テーマスタイルを document.head に挿入する（冪等）
     */
    apply: function () {
      if (typeof document === 'undefined' || !document.head) {
        return;
      }

      if (document.getElementById(D.skin.styleId)) {
        return;
      }

      var accent = (D.CONFIG && D.CONFIG.ACCENT) ? D.CONFIG.ACCENT : '#0b5cab';
      var t = tableTokens(accent);

      var css = [
        ':root {',
        '  --primary: ' + accent + ' !important;',
        '  --el-color-text: ' + accent + ' !important;',
        '  --el-color-primary-hover: ' + accent + ' !important;',
        '  font-family: "BIZ UDPGothic", "Meiryo", "Yu Gothic UI", system-ui, sans-serif !important;',
        '}',
        '',
        'body {',
        '  font-family: "BIZ UDPGothic", "Meiryo", "Yu Gothic UI", system-ui, sans-serif !important;',
        '}',
        '',
        '/* カレンダー共通: 日付の24px枠でUDフォントの2桁数字が折り返すのを防ぐ。',
        '   選択中・範囲内・無効日の色と枠寸法はポータル標準を維持する。 */',
        '.el-picker-panel .el-date-table-cell__text {',
        '  white-space: nowrap !important;',
        '  word-break: normal !important;',
        '  overflow-wrap: normal !important;',
        '}',
        '.el-picker-panel .el-date-table .el-date-table-cell__text {',
        '  font-size: 12px !important;',
        '}',
        '.el-picker-panel .el-month-table .el-date-table-cell__text,',
        '.el-picker-panel .el-year-table .el-date-table-cell__text {',
        '  font-size: 14px !important;',
        '}',
        '',
        '/* 案B: 表のセル数字を等幅にして縦比較しやすくする */',
        '.el-table th,',
        '.el-table td {',
        '  font-variant-numeric: tabular-nums !important;',
        '}',
        '',
        '/* Tailwind ユーティリティの保険 */',
        '.bg-primary { background-color: ' + accent + ' !important; }',
        '.text-primary { color: ' + accent + ' !important; }',
        '.border-primary { border-color: ' + accent + ' !important; }',
        '',
        '/* 案A: コントラスト改善（実測値に基づく WCAG 2.1 AA 適合） */',
        '/* 「データなし」文字色 (WCAG AA 6.51) */',
        '.el-table__empty-text {',
        '  color: ' + t.emptyFg + ' !important;',
        '  background-color: ' + t.rowOdd + ' !important;',
        '}',
        '',
        '/* 画面タイトル見出し (WCAG AA 13.02) */',
        'h1.page-title,',
        '.main h1,',
        'main h1 {',
        '  color: ' + t.cellFg + ' !important;',
        '  font-weight: 600 !important;',
        '}',
        '',
        '/* W1-1: ポータル標準の灰色を黒に上書き。',
        '   実測（docs/17 §8）で `.cell` が #777777 だった。**表の中に限定して**当てる',
        '   （素の `.cell` は表以外の要素にも当たりうるため範囲を絞る）。 */',
        '.el-table .cell {',
        '  color: #000000 !important;',
        '}',
        '.el-table__empty-text {',
        '  color: #000000 !important;',
        '}',
        ':root {',
        '  --el-text-color-regular: #000000 !important;',
        '  --el-text-color-primary: #000000 !important;',
        '  --el-text-color-secondary: #000000 !important;',
        '}',
        '',
        '/* W1-2: 表示条件パネルを1段組化 */',
        '[data-dbsext-cond-panel] > div {',
        '  flex-wrap: wrap !important;',
        '}',
        '[data-dbsext-cond-panel] > div > div {',
        '  flex-basis: 100% !important;',
        '  padding-right: 0 !important;',
        '}',
        '/* W1-2: ラベル（display:contents）の子要素に nowrap を当てる */',
        '[data-dbsext-cond-panel] label > * {',
        '  white-space: nowrap !important;',
        '}',
        '',
        '/* W1-3: 戻るボタンを非表示 */',
        '[data-dbsext-hidden-back="1"] {',
        '  display: none !important;',
        '}',
        '',
        '/* --- 画面分割で使うときの横幅 ------------------------------------------',
        '   ポータルの body には `min-width: 1900px` が入っている。',
        '   **1900px未満の画面では、ページ全体が横スクロールする。**',
        '',
        '   現場では「Windowsキー + →」で画面を左右に分けて使うことがある。',
        '   FHD の半分 = 960px。実測（investigation/out/snap-widths.json）:',
        '',
        '     960px幅・そのまま … 971px が画面外。表を見るには**ページごと**横に送る必要があり、',
        '                          その間サイドバーもヘッダも視界から消える',
        '     960px幅・緩和後   … 画面外 0px。表は自前のスクロール領域（約561px）の中で横に送る',
        '',
        '   ページ全体を送るより、表の中だけを送る方がはるかに扱いやすい。',
        '   先頭列は固定してあり（案3）、横スクロールバーも常時見える（table-wrap.js）ので、',
        '   狭い幅でも「どの車両の行か」を見失わない。',
        '',
        '   **1900px以上の画面には一切影響しない**（メディアクエリが効かないため）。',
        '   FHD全画面が主流という前提を壊さずに、分割して使う人だけが得をする。',
        '------------------------------------------------------------------------ */',
        '@media (max-width: 1899px) {',
        '  body {',
        '    min-width: 0 !important;',
        '  }',
        '}',
        '',
        '/* 案C: サイドバー縮小 (280px -> 180px) */',
        '.sidebar,',
        '.w-\\[280px\\],',
        '[class*="w-[280px]"] {',
        '  width: 180px !important;',
        '  flex: 0 0 180px !important;',
        '  min-width: 180px !important;',
        '  max-width: 180px !important;',
        '}',
        '',
        '.sidebar .menu-item > a,',
        '.sidebar .menu a,',
        '.sidebar a,',
        '[class*="w-[280px]"] a.block.w-full,',
        'a.block.w-full.p-2 {',
        '  font-size: 14px !important;',
        '  padding: 6px 8px !important;',
        '  height: 34px !important;',
        '  line-height: 22px !important;',
        '}',
        '',
        '.sidebar-head,',
        '[class*="w-[280px]"] > div:first-child,',
        '.sidebar .brand {',
        '  font-size: 13px !important;',
        '  padding: 10px 8px !important;',
        '}',
        '',
        // ===================================================================
        // 表の共通スタイル。**表の見た目はここだけで決める。**
        // ===================================================================
      ].concat(tableCss(t)).concat([
        '',
        '/* --- ビーコン一覧拡張パネル --------------------------------------------- */',
        '[data-dbsext-beacons-panel] {',
        '  margin: 16px 0;',
        '  padding: 16px;',
        '  background-color: #ffffff !important;',
        '  border: 1px solid #dcdfe6 !important;',
        '  border-radius: 4px !important;',
        '}',
        '[data-dbsext-beacons-panel] h2 {',
        '  font-size: 16px !important;',
        '  font-weight: 600 !important;',
        '  margin: 0 0 12px 0 !important;',
        '  color: #303133 !important;',
        '}',
        '[data-dbsext-beacons-panel] .dbsext-beacons-actions {',
        '  margin-bottom: 12px !important;',
        '  display: flex !important;',
        '  align-items: center !important;',
        '  gap: 12px !important;',
        '}',
        '[data-dbsext-beacons-panel] .dbsext-btn {',
        '  padding: 6px 14px !important;',
        '  background-color: ' + accent + ' !important;',
        '  color: #ffffff !important;',
        '  border: none !important;',
        '  border-radius: 4px !important;',
        '  cursor: pointer !important;',
        '  font-size: 14px !important;',
        '}',
        '[data-dbsext-beacons-panel] .dbsext-btn:disabled {',
        '  background-color: #a0cfff !important;',
        '  cursor: not-allowed !important;',
        '}',
        '/* スクロールと見た目は共通側（[data-dbsext-table-scroll]）が持つ。',
        '   ここは配置だけ。 */',
        '[data-dbsext-beacons-panel] .dbsext-beacons-table-wrap {',
        '  margin-top: 12px !important;',
        '}',
        '[data-dbsext-beacons-panel] .dbsext-beacons-warn {',
        '  color: #e6a23c !important;',
        '  background-color: #fdf6ec !important;',
        '  border: 1px solid #faecd8 !important;',
        '  padding: 8px 12px !important;',
        '  border-radius: 4px !important;',
        '  margin-bottom: 12px !important;',
        '  font-size: 13px !important;',
        '}',
        '[data-dbsext-beacons-panel] .dbsext-beacons-error {',
        '  color: #f56c6c !important;',
        '  background-color: #fef0f0 !important;',
        '  border: 1px solid #fde2e2 !important;',
        '  padding: 8px 12px !important;',
        '  border-radius: 4px !important;',
        '  margin-bottom: 12px !important;',
        '  font-size: 13px !important;',
        '}',
        '/* ビーコン一覧の表は横に長いので、最低幅だけ与える。',
        '   色・余白・固定などの見た目は共通側（[data-dbsext-table]）が持つ。 */',
        '[data-dbsext-beacons-table] {',
        '  min-width: 1100px !important;',
        '}',
        '[data-dbsext-beacons-native-modal] {',
        '  display: contents !important;',
        '  pointer-events: none !important;',
        '}',
        '[data-dbsext-beacons-native-modal] .dbsext-beacons-native-backdrop {',
        '  position: fixed !important;',
        '  inset: 0 !important;',
        '  z-index: 1400 !important;',
        '  width: 100% !important;',
        '  height: 100% !important;',
        '  border: 0 !important;',
        '  background: rgba(17, 24, 39, 0.58) !important;',
        '  pointer-events: auto !important;',
        '  cursor: default !important;',
        '}',
        '.mb-4.dbsext-beacons-native-modal-open {',
        '  position: fixed !important;',
        '  top: 180px !important;',
        '  right: 4vw !important;',
        '  bottom: auto !important;',
        '  left: 4vw !important;',
        '  z-index: 1401 !important;',
        '  box-sizing: border-box !important;',
        '  max-height: 36vh !important;',
        '  margin: 0 !important;',
        '  padding: 18px !important;',
        '  overflow: auto !important;',
        '  background: #ffffff !important;',
        '  border-radius: 6px !important;',
        '  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.38) !important;',
        '}',
        '[data-dbsext-beacons-native-modal] .dbsext-beacons-native-header {',
        '  position: fixed !important;',
        '  top: 120px !important;',
        '  right: 220px !important;',
        '  left: 4vw !important;',
        '  z-index: 1402 !important;',
        '  display: flex !important;',
        '  align-items: center !important;',
        '  gap: 16px !important;',
        '  min-height: 44px !important;',
        '  padding: 8px 14px !important;',
        '  background: #ffffff !important;',
        '  border-radius: 6px !important;',
        '  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3) !important;',
        '  color: #303133 !important;',
        '  pointer-events: auto !important;',
        '}',
        '[data-dbsext-beacons-native-modal] .dbsext-beacons-native-header span {',
        '  color: #606266 !important;',
        '  font-size: 13px !important;',
        '}',
        '[data-dbsext-beacons-native-modal] .dbsext-beacons-native-close {',
        '  margin-left: auto !important;',
        '  padding: 6px 18px !important;',
        '  border: 1px solid ' + accent + ' !important;',
        '  border-radius: 4px !important;',
        '  background: #ffffff !important;',
        '  color: ' + accent + ' !important;',
        '  cursor: pointer !important;',
        '}',
        '',
        '/* --- vehicle-problems 自前テーブル --- */',
        '[data-dbsext-vehicle-problems] {',
        '  margin: 16px 0 !important;',
        '}',
        '[data-dbsext-vehicle-problems] .dbsext-vp-header {',
        '  display: flex !important;',
        '  align-items: center !important;',
        '  gap: 16px !important;',
        '  margin-bottom: 8px !important;',
        '}',
        '[data-dbsext-vehicle-problems] .dbsext-vp-header h3 {',
        '  margin: 0 !important;',
        '  font-size: 16px !important;',
        '  font-weight: bold !important;',
        '}',
        '[data-dbsext-vehicle-problems] .dbsext-vp-status {',
        '  font-size: 12px !important;',
        '  color: #666 !important;',
        '}',
        '[data-dbsext-vehicle-problems] .dbsext-vp-error {',
        '  font-size: 12px !important;',
        '  color: #d9534f !important;',
        '}',
        '/* スクロールと見た目は共通側が持つ。ここは枠線と高さの好みだけ。 */',
        '[data-dbsext-vehicle-problems] .dbsext-vp-table-wrap {',
        '  max-height: 60vh !important;',
        '  border: 1px solid ' + t.border + ' !important;',
        '}',
        '',
        '/* --- ポート一括操作（契約§6の限定例外。AGENTS.md参照） --- */',
        '.dbsext-port-bulk-panel {',
        '  margin: 16px 0 !important;',
        '  padding: 12px !important;',
        '  border: 1px solid ' + accent + ' !important;',
        '  border-radius: 6px !important;',
        '}',
        '.dbsext-port-bulk-panel h2 {',
        '  margin: 0 0 8px !important;',
        '  font-size: 15px !important;',
        '  font-weight: bold !important;',
        '  color: ' + accent + ' !important;',
        '}',
        '.dbsext-port-bulk-panel h3 {',
        '  margin: 0 0 8px !important;',
        '  font-size: 13px !important;',
        '}',
        '.dbsext-port-bulk-status {',
        '  font-size: 12px !important;',
        '  color: #666 !important;',
        '  margin-bottom: 6px !important;',
        '}',
        '.dbsext-port-bulk-status--error {',
        '  color: #d9534f !important;',
        '}',
        '.dbsext-port-bulk-toolbar {',
        '  display: flex !important;',
        '  align-items: center !important;',
        '  gap: 10px !important;',
        '  flex-wrap: wrap !important;',
        '  margin-bottom: 10px !important;',
        '}',
        '.dbsext-port-bulk-count {',
        '  font-size: 12px !important;',
        '  color: #333 !important;',
        '}',
        '.dbsext-port-bulk-table-wrap {',
        '  max-height: 55vh !important;',
        '  border: 1px solid ' + t.border + ' !important;',
        '}',
        '.dbsext-port-bulk-confirm-targets {',
        '  max-height: 30vh !important;',
        '  overflow: auto !important;',
        '  margin: 0 0 10px !important;',
        '  padding-left: 20px !important;',
        '}',
        '.dbsext-port-bulk-confirm-buttons {',
        '  display: flex !important;',
        '  gap: 10px !important;',
        '}',
        '.dbsext-port-bulk-result-list {',
        '  max-height: 40vh !important;',
        '  overflow: auto !important;',
        '  list-style: none !important;',
        '  margin: 8px 0 !important;',
        '  padding: 0 !important;',
        '}',
        '.dbsext-port-bulk-result-item {',
        '  font-size: 12px !important;',
        '  padding: 2px 0 !important;',
        '}',
        '.dbsext-port-bulk-result-item--failed {',
        '  color: #d9534f !important;',
        '}',
        '.dbsext-port-bulk-result-item--skipped {',
        '  color: #999 !important;',
        '}',
        '.dbsext-port-bulk-checkbox {',
        '  cursor: pointer !important;',
        '  width: 15px !important;',
        '  height: 15px !important;',
        '  accent-color: ' + accent + ' !important;',
        '}',
        '[data-dbsext-port-bulk-panel] .dbsext-btn {',
        '  padding: 6px 14px !important;',
        '  background-color: ' + accent + ' !important;',
        '  color: #ffffff !important;',
        '  border: none !important;',
        '  border-radius: 4px !important;',
        '  cursor: pointer !important;',
        '  font-size: 13px !important;',
        '}',
        '[data-dbsext-port-bulk-panel] .dbsext-btn:disabled {',
        '  background-color: #a0cfff !important;',
        '  cursor: not-allowed !important;',
        '}',
        '[data-dbsext-port-bulk-panel] .dbsext-btn--plain {',
        '  background-color: #ffffff !important;',
        '  color: ' + accent + ' !important;',
        '  border: 1px solid ' + accent + ' !important;',
        '}',
        '',
        '/* --- 車両情報履歴: 既存地図の拡大表示（W4） --- */',
        '.dbsext-history-map-expanded {',
        '  position: fixed !important;',
        '  top: 0 !important;',
        '  left: 0 !important;',
        '  width: 100vw !important;',
        '  height: 100vh !important;',
        '  z-index: 2147483000 !important;',
        '  box-sizing: border-box !important;',
        '  margin: 0 !important;',
        '  background-color: #ffffff !important;',
        '}',
        '.dbsext-history-map-btn-host {',
        '  display: block !important;',
        '  margin-bottom: 8px !important;',
        '}',
        '.dbsext-history-map-btn {',
        '  display: inline-flex !important;',
        '  align-items: center !important;',
        '  gap: 6px !important;',
        '  padding: 6px 14px !important;',
        '  background-color: #ffffff !important;',
        '  color: ' + accent + ' !important;',
        '  border: 1px solid ' + accent + ' !important;',
        '  border-radius: 4px !important;',
        '  font-size: 13px !important;',
        '  font-weight: bold !important;',
        '  cursor: pointer !important;',
        '  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1) !important;',
        '  transition: all 0.2s ease !important;',
        '}',
        '.dbsext-history-map-btn:hover {',
        '  opacity: 0.9 !important;',
        '}',
        '.dbsext-history-map-close-btn {',
        '  position: fixed !important;',
        '  top: 16px !important;',
        '  right: 16px !important;',
        '  z-index: 2147483001 !important;',
        '  padding: 8px 16px !important;',
        '  background-color: #ffffff !important;',
        '  color: #000000 !important;',
        '  border: 1px solid ' + t.border + ' !important;',
        '  border-radius: 6px !important;',
        '  font-size: 14px !important;',
        '  font-weight: bold !important;',
        '  cursor: pointer !important;',
        '  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25) !important;',
        '}',
        '.dbsext-history-map-close-btn:hover {',
        '  opacity: 0.9 !important;',
        '}'
      ]).join('\n');

      var styleEl = document.createElement('style');
      styleEl.id = D.skin.styleId;
      styleEl.setAttribute('data-dbsext-skin', '1');
      styleEl.textContent = css;

      document.head.appendChild(styleEl);
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 表の共通コア（table-kit）
 *
 * ---------------------------------------------------------------------------
 * なぜ「共通の基底クラス」ではなく「共通コア＋アダプタ」なのか
 * ---------------------------------------------------------------------------
 * 表は2種類あり、**行の持ち主が違う**。
 *
 *   ポータル表 … ポータルが描画済みの <tr>。行の中に **Vueのイベントハンドラを持つ
 *                 操作ボタン**（解錠・再配置・メンテナンス）が入っている。
 *                 並べ替えは appendChild で並べ直す。絞り込みは display:none。
 *   自前表     … 配列データから拡張が描画する。並べ替え・絞り込みは再描画。
 *
 * ポータル表を「再描画」にすると操作ボタンのVueハンドラが壊れる。
 * これは契約§6「ポータルの既存DOMを削除・移動しない」に正面から反する
 * （`tests/test_table_columns.js` が `btn.customProp === 'unmodified'` で検証済み）。
 *
 * したがって**行をどう動かすかは共有できない**。共有するのはここに置いた4つだけ:
 *
 *   1. compare()            … 並び順の決め方（自然順・数値・ポート名の特別扱い）
 *   2. matchesFilter()      … 絞り込みの判定（文字列 / 数値の範囲）
 *   3. buildHeaderControls()… 見出しの操作UI（同じマークアップ・同じCSS）
 *   4. createState()        … 状態の持ち方
 *
 * これで「同じ改修がすべての表へ伝播する」ことと、
 * 「ポータルDOMを壊さない」ことを両立させる。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  // ---------------------------------------------------------------------------
  // 絞り込みの種類
  //
  // **列によって、文字列の部分一致より「以上・以下」の方が役に立つ。**
  // 電圧やバッテリー残量は「3.5V以下だけ見たい」という使い方をする。
  // ここを1箇所の宣言表にしておけば、現場からの要望に応じて
  // **1行足すだけ**で切り替えられる。
  // ---------------------------------------------------------------------------

  var FILTER_TEXT = 'text';
  var FILTER_NUMBER = 'number';
  // 列挙値の列（公開設定など）向け。文字列部分一致だと、選択肢の一方が
  // もう一方の部分文字列になる場合に誤って両方ヒットする（例:「公開」は
  // 「非公開」の部分文字列）。そのためプルダウン選択式は必ず完全一致で絞り込む
  var FILTER_SELECT = 'select';

  /**
   * 列名 → 絞り込みの種類。**ここが唯一の宣言場所。**
   *
   * 判定は「完全一致」ではなく「見出しがこの語を含むか」で行う。
   * 実際の見出しは `ビーコンバッテリー残量[%]` のように単位や修飾が付くため、
   * 完全一致にすると**1列も一致せず、静かに文字列絞り込みのままになる**
   * （table-columns で同じ失敗を1度している）。
   *
   * 追加するときは、**部分一致で他の列を巻き込まないか**を確かめること。
   * 例: `残量` は良いが `量` だけにすると `交通量` のような列まで数値扱いになる。
   */
  var NUMERIC_COLUMN_HINTS = [
    '電圧',
    'バッテリー',
    '残量',
    '台数',
    'ラック数'
  ];

  /** 見出し名から絞り込みの種類を決める */
  function filterKindFor(columnLabel) {
    var label = String(columnLabel == null ? '' : columnLabel);
    for (var i = 0; i < NUMERIC_COLUMN_HINTS.length; i++) {
      if (label.indexOf(NUMERIC_COLUMN_HINTS[i]) >= 0) return FILTER_NUMBER;
    }
    return FILTER_TEXT;
  }

  /**
   * セルの文字列から数値を取り出す。
   *
   * 実データには単位や記号が混ざる（`3.9V` / `80%` / `1,200`）。
   * また値が無い行は `ー` や空文字で表される。
   * **取り出せなければ null を返す。0 と混同してはいけない。**
   */
  function toNumber(text) {
    if (text === null || text === undefined) return null;
    if (typeof text === 'number') return isFinite(text) ? text : null;
    var cleaned = String(text).replace(/,/g, '');
    var m = cleaned.match(/-?\d+(?:\.\d+)?/);
    if (!m) return null;
    var n = Number(m[0]);
    return isFinite(n) ? n : null;
  }

  // ---------------------------------------------------------------------------
  // 並び順
  // ---------------------------------------------------------------------------

  /**
   * ポート名の並び順キー。`A-12` のような英字＋番号を、
   * 英字→数値の順で自然に並べる。数値部分を持たないものは後ろへ。
   */
  function portSortKey(name) {
    if (name === null || name === undefined) return [1, '', 0, ''];
    var str = String(name);
    var m = str.trim().match(/^\s*([A-Za-z]*)-?(\d+)/);
    if (m) return [0, m[1].toUpperCase(), Number(m[2]), str];
    return [1, '', 0, str];
  }

  function comparePortKeys(a, b) {
    if (a[0] !== b[0]) return a[0] - b[0];
    if (a[1] !== b[1]) return a[1].localeCompare(b[1]);
    if (a[2] !== b[2]) return a[2] - b[2];
    return a[3].localeCompare(b[3], undefined, { numeric: true, sensitivity: 'base' });
  }

  function isPortColumn(label) {
    return label === 'ポート名' || label === 'ポート';
  }

  /**
   * 2つのセル値を比べる。
   *
   * @param {string} a
   * @param {string} b
   * @param {object} [opts] columnLabel … 列名（ポート名の特別扱いに使う）
   *                        numeric     … 数値として比べる（列全体が数値のとき）
   */
  function compare(a, b, opts) {
    var options = opts || {};
    var textA = a === null || a === undefined ? '' : String(a).trim();
    var textB = b === null || b === undefined ? '' : String(b).trim();

    if (isPortColumn(options.columnLabel)) {
      return comparePortKeys(portSortKey(textA), portSortKey(textB));
    }
    if (options.numeric) {
      // 空欄は一番小さいものとして扱う（並べたときに端へ寄る）
      var numA = textA === '' ? -Infinity : Number(textA);
      var numB = textB === '' ? -Infinity : Number(textB);
      if (!isFinite(numA)) numA = -Infinity;
      if (!isFinite(numB)) numB = -Infinity;
      return numA - numB;
    }
    return textA.localeCompare(textB, undefined, { numeric: true, sensitivity: 'base' });
  }

  /** 列の値がすべて数値として扱えるか（空欄は無視。1つも値が無ければ false） */
  function isNumericColumn(values) {
    var seen = 0;
    for (var i = 0; i < values.length; i++) {
      var text = values[i] === null || values[i] === undefined ? '' : String(values[i]).trim();
      if (text === '') continue;
      seen++;
      if (isNaN(Number(text))) return false;
    }
    return seen > 0;
  }

  // ---------------------------------------------------------------------------
  // 絞り込みの判定
  // ---------------------------------------------------------------------------

  /**
   * 1セルが絞り込み条件に合うか。
   *
   * @param {string} cellText セルの表示文字列
   * @param {object} cond     { kind, text } または { kind, min, max }
   * @returns {boolean}
   */
  function matchesFilter(cellText, cond) {
    if (!cond) return true;

    if (cond.kind === FILTER_NUMBER) {
      var hasMin = cond.min !== '' && cond.min !== null && cond.min !== undefined;
      var hasMax = cond.max !== '' && cond.max !== null && cond.max !== undefined;
      if (!hasMin && !hasMax) return true;

      var value = toNumber(cellText);
      // **値が無い行は、範囲を指定した時点で対象外。**
      // `ー`（電圧なし）は「3.5以上」を満たしようがない。
      // ここで通すと、絞り込んだのに空の行が並んで意味をなさなくなる。
      if (value === null) return false;

      if (hasMin) {
        var min = toNumber(cond.min);
        if (min !== null && value < min) return false;
      }
      if (hasMax) {
        var max = toNumber(cond.max);
        if (max !== null && value > max) return false;
      }
      return true;
    }

    if (cond.kind === FILTER_SELECT) {
      var selected = String(cond.text == null ? '' : cond.text);
      if (selected === '') return true; // 「すべて」
      var cellValue = cellText === null || cellText === undefined ? '' : String(cellText);
      return cellValue === selected; // **完全一致。** 部分一致にすると列挙値どうしが誤って重なりうる
    }

    var needle = String(cond.text == null ? '' : cond.text);
    if (needle === '') return true;
    var hay = cellText === null || cellText === undefined ? '' : String(cellText);
    return hay.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase()) >= 0;
  }

  /** 条件が1つでも入っているか */
  function hasAnyCondition(conditions) {
    for (var key in conditions) {
      var cond = conditions[key];
      if (!cond) continue;
      if (cond.kind === FILTER_NUMBER) {
        if ((cond.min !== '' && cond.min != null) || (cond.max !== '' && cond.max != null)) return true;
      } else if (cond.text) {
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 状態
  // ---------------------------------------------------------------------------

  function createState() {
    return {
      sortColIndex: null,
      sortOrder: null,      // 'asc' | 'desc'
      conditions: {}        // 列番号 -> { kind, text } / { kind, min, max }
    };
  }

  function conditionFor(state, colIndex, columnLabel) {
    if (!state.conditions[colIndex]) {
      state.conditions[colIndex] = { kind: filterKindFor(columnLabel), text: '', min: '', max: '' };
    }
    return state.conditions[colIndex];
  }

  // ---------------------------------------------------------------------------
  // 見出しの操作UI
  // ---------------------------------------------------------------------------

  function makeInput(attrName, placeholder, title) {
    var input = document.createElement('input');
    input.type = 'text';
    input.setAttribute(attrName, '1');
    input.placeholder = placeholder;
    if (title) input.title = title;
    // クリックやキー操作がポータルの並べ替え等へ伝わらないようにする
    input.addEventListener('click', function (e) { e.stopPropagation(); });
    input.addEventListener('keydown', function (e) { e.stopPropagation(); });
    return input;
  }

  /**
   * 見出しへ「並べ替え」と「絞り込み」を足す。**全家族で同じものを使う。**
   *
   * 見た目はCSS（skin.js）が持つ。ここではマークアップと配線だけ。
   *
   * @param {object} spec
   *   columnLabel   … 列名（絞り込みの種類の判定に使う）
   *   sortMode      … 'indicator'（見出し文字の隣に▲を足す）/ 'button'（見出し全体をボタンに）
   *   onSort        … 並べ替えが押された
   *   onFilter      … 絞り込みが変わった（引数は条件オブジェクト）
   *   filterOptions … 列挙値の配列（例: ['公開','非公開']）を渡すと、文字入力の代わりに
   *                   プルダウン選択式の絞り込みになる（先頭に「すべて」を自動で足す）。
   *                   **列名によらず、渡された時点で選択式が優先される。**
   *                   値の完全一致で絞り込む（部分一致にすると「公開」が「非公開」も
   *                   拾ってしまうため）
   * @returns {object} { sortEl, filterWrap, condition, syncFromState }
   */
  function buildHeaderControls(spec) {
    var columnLabel = spec.columnLabel || '';
    var hasSelectOptions = Array.isArray(spec.filterOptions) && spec.filterOptions.length > 0;
    var kind = hasSelectOptions ? FILTER_SELECT : filterKindFor(columnLabel);
    var condition = { kind: kind, text: '', min: '', max: '' };

    // --- 並べ替え ---
    var sortEl;
    var sortArrowEl; // 'button'モードのときだけ使う（矢印だけを薄く/濃くするため見出し文字と分ける）
    if (spec.sortMode === 'button') {
      sortEl = document.createElement('button');
      sortEl.type = 'button';
      sortEl.className = 'dbsext-th-sort';
      sortEl.title = 'クリックで並べ替え';

      var labelEl = document.createElement('span');
      labelEl.textContent = columnLabel;
      sortEl.appendChild(labelEl);

      // 並べ替えが働いていないときも矢印を薄く表示し、この列が並べ替え可能だと
      // 分かるようにする（'indicator'モードは元から同じ考え方で薄い▲を出していた。
      // 'button'モードだけ、働いたときにしか矢印が出ない仕様になっていたのを揃えた）
      sortArrowEl = document.createElement('span');
      sortArrowEl.className = 'dbsext-th-sort-arrow';
      sortArrowEl.textContent = ' ▲';
      sortArrowEl.style.opacity = '0.3';
      sortEl.appendChild(sortArrowEl);
    } else {
      sortEl = document.createElement('span');
      sortEl.setAttribute('data-dbsext-sort', '1');
      sortEl.textContent = ' ▲';
      sortEl.style.opacity = '0.3';
    }
    sortEl.addEventListener('click', function (e) {
      e.stopPropagation();
      if (typeof spec.onSort === 'function') spec.onSort();
    });

    // --- 絞り込み ---
    var filterWrap = document.createElement('div');
    filterWrap.className = 'dbsext-th-filters';

    var inputs = [];
    function notify() {
      if (typeof spec.onFilter === 'function') spec.onFilter(condition);
    }

    if (kind === FILTER_SELECT) {
      var select = document.createElement('select');
      select.setAttribute('data-dbsext-filter-select', '1');
      select.title = columnLabel + ' で絞り込み';
      select.addEventListener('click', function (e) { e.stopPropagation(); });
      select.addEventListener('keydown', function (e) { e.stopPropagation(); });

      var allOption = document.createElement('option');
      allOption.value = '';
      allOption.textContent = 'すべて';
      select.appendChild(allOption);

      // 重複は1つにまとめる。表示順は呼び出し側が渡した順のまま
      var seen = Object.create(null);
      for (var oi = 0; oi < spec.filterOptions.length; oi++) {
        var optValue = String(spec.filterOptions[oi]);
        if (seen[optValue]) continue;
        seen[optValue] = true;
        var opt = document.createElement('option');
        opt.value = optValue;
        opt.textContent = optValue;
        select.appendChild(opt);
      }

      select.addEventListener('change', function () { condition.text = select.value; notify(); });
      filterWrap.appendChild(select);
      inputs.push({ key: 'text', el: select });
    } else if (kind === FILTER_NUMBER) {
      // 「以上」「以下」の2欄。**空欄は「制限なし」**
      var minInput = makeInput('data-dbsext-filter-min', '以上', columnLabel + ' がこの値以上');
      var maxInput = makeInput('data-dbsext-filter-max', '以下', columnLabel + ' がこの値以下');
      minInput.addEventListener('input', function () { condition.min = minInput.value; notify(); });
      maxInput.addEventListener('input', function () { condition.max = maxInput.value; notify(); });
      filterWrap.appendChild(minInput);
      filterWrap.appendChild(maxInput);
      inputs.push({ key: 'min', el: minInput }, { key: 'max', el: maxInput });
    } else {
      var textInput = makeInput('data-dbsext-filter', '絞り込み', columnLabel + ' で絞り込み');
      textInput.addEventListener('input', function () { condition.text = textInput.value; notify(); });
      filterWrap.appendChild(textInput);
      inputs.push({ key: 'text', el: textInput });
    }

    return {
      sortEl: sortEl,
      sortArrowEl: sortArrowEl, // 'button'モードのみ。矢印だけを検証したいテスト用
      filterWrap: filterWrap,
      condition: condition,
      kind: kind,
      /** 状態側の値を入力欄へ反映する（再適用で作り直したときのため） */
      syncFromState: function (saved) {
        if (!saved) return;
        for (var i = 0; i < inputs.length; i++) {
          var key = inputs[i].key;
          var value = saved[key] === undefined || saved[key] === null ? '' : String(saved[key]);
          var el = inputs[i].el;
          if (el) {
            if (typeof document !== 'undefined' && document.activeElement === el) {
              if (el.value !== value) {
                var sStart = el.selectionStart;
                var sEnd = el.selectionEnd;
                el.value = value;
                try {
                  if (typeof sStart === 'number' && typeof sEnd === 'number') {
                    el.setSelectionRange(sStart, sEnd);
                  }
                } catch (e) {}
              }
            } else {
              if (el.value !== value) el.value = value;
            }
          }
          condition[key] = value;
        }
      },
      /** 並べ替えの表示を更新する。**働いていないときも矢印は薄く出す**（この列が
       * 並べ替え可能だと分かるように。indicatorモードは元からこの考え方だった） */
      updateSortIndicator: function (isActive, order) {
        if (spec.sortMode === 'button') {
          sortArrowEl.textContent = isActive ? (order === 'asc' ? ' ▲' : ' ▼') : ' ▲';
          sortArrowEl.style.opacity = isActive ? '1' : '0.3';
          return;
        }
        sortEl.textContent = isActive ? (order === 'asc' ? ' ▲' : ' ▼') : ' ▲';
        sortEl.style.opacity = isActive ? '1' : '0.3';
      }
    };
  }

  D.tableKit = {
    FILTER_TEXT: FILTER_TEXT,
    FILTER_NUMBER: FILTER_NUMBER,
    FILTER_SELECT: FILTER_SELECT,
    NUMERIC_COLUMN_HINTS: NUMERIC_COLUMN_HINTS,

    filterKindFor: filterKindFor,
    toNumber: toNumber,
    compare: compare,
    isNumericColumn: isNumericColumn,
    isPortColumn: isPortColumn,
    portSortKey: portSortKey,
    matchesFilter: matchesFilter,
    hasAnyCondition: hasAnyCondition,
    createState: createState,
    conditionFor: conditionFor,
    buildHeaderControls: buildHeaderControls
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 自前表（データ駆動）のアダプタ
 *
 * 配列データと列定義から表を描く。並べ替え・絞り込みは**再描画**で行う。
 * 判定ロジック（並び順・絞り込み・見出しUI）は `table-kit` が持つ。
 *
 * ---------------------------------------------------------------------------
 * なぜ切り出したか
 * ---------------------------------------------------------------------------
 * ビーコン一覧と問題申告一覧（拡張）が**112行中87行まで同じコード**を持っていた
 * （2026-08-10 実測）。差分は「セルをリンクにするかどうか」と空表の文言だけ。
 * その結果、片方だけ直した改修が伝播せず、**同じ「自前表」なのに見た目が
 * 食い違っていた**（見出しが灰と青、文字が14pxと13px…）。
 *
 * ここに1つ置き、違いは**列定義のセルレンダラ**として渡す。
 *
 * **ポータル表には使えない。** あちらは行の中にVueのイベントハンドラを持つ
 * 操作ボタンがあり、再描画すると壊れる（契約§6）。ポータル表は table-tools。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  function kit() {
    return D.tableKit;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild); // dbsext:own-ui
  }

  /**
   * 表を描いて container へ入れる。
   *
   * @param {object} spec
   *   container   … 描画先（中身は消して作り直す）
   *   rows        … データ配列
   *   columns     … [{ label, value(row), render(td, row), filterOptions }]
   *                 render を渡すとセルの中身を自前で作れる（リンク等）。
   *                 filterOptions（例: ['公開','非公開']）を渡すと、その列の
   *                 見出し絞り込みが文字入力ではなくプルダウン選択式になる
   *                 （table-kit.buildHeaderControls参照。完全一致で絞り込む）
   *   tableAttrs  … 表に付ける属性 { 'data-dbsext-beacons-table': '1', ... }
   *   emptyText   … 絞り込み結果が0件のときの文言
   *   initialSort … { columnIndex, direction } 省略時は並べ替えなし
   *   initialState … 既存表をデータ更新で描き直すときの状態（並べ替え・絞り込み）
   * @returns {object} { table, refresh }
   */
  function render(spec) {
    var container = spec.container;
    var rows = spec.rows || [];
    var columns = spec.columns || [];
    if (!container) return null;

    clear(container);

    var table = document.createElement('table');
    // **全家族共通の目印。見た目のCSSはすべてこれを見る（skin.js の tableCss）。**
    // これが無いと、ヘッダ固定もゼブラも横スクロールも一切効かない。
    table.setAttribute('data-dbsext-table', 'custom');
    if (spec.tableAttrs) {
      for (var attr in spec.tableAttrs) {
        table.setAttribute(attr, spec.tableAttrs[attr]);
      }
    }

    var thead = document.createElement('thead');
    var headerRow = document.createElement('tr');
    var tbody = document.createElement('tbody');

    var state = kit().createState();
    // データ更新で表を描き直す場合も、利用者が操作中の条件を失わせない。
    // sortColIndex は null/undefined のとき未選択として扱い、条件は後段の
    // 見出しコントロール生成時に各入力へ同期する。
    var initialState = spec.initialState || null;
    if (initialState && typeof initialState.sortColIndex === 'number') {
      state.sortColIndex = initialState.sortColIndex;
      state.sortOrder = initialState.sortOrder === 'desc' ? 'desc' : 'asc';
    }
    if (spec.initialSort && typeof spec.initialSort.columnIndex === 'number') {
      state.sortColIndex = spec.initialSort.columnIndex;
      state.sortOrder = spec.initialSort.direction === 'desc' ? 'desc' : 'asc';
    }

    var controlsByColumn = [];

    function valueOf(column, row) {
      var v = column.value ? column.value(row) : '';
      return v === null || v === undefined ? '' : String(v);
    }

    function updateSortIndicators() {
      for (var i = 0; i < controlsByColumn.length; i++) {
        controlsByColumn[i].updateSortIndicator(state.sortColIndex === i, state.sortOrder);
      }
    }

    function refresh() {
      clear(tbody);

      // --- 絞り込み ---
      var kept = [];
      for (var i = 0; i < rows.length; i++) {
        var ok = true;
        for (var c = 0; c < columns.length; c++) {
          if (!kit().matchesFilter(valueOf(columns[c], rows[i]), state.conditions[c])) {
            ok = false;
            break;
          }
        }
        if (ok) kept.push({ row: rows[i], originalIndex: i });
      }

      // --- 並べ替え ---
      if (state.sortColIndex !== null && state.sortColIndex !== undefined) {
        var col = columns[state.sortColIndex];
        if (col) {
          var values = [];
          for (var v = 0; v < kept.length; v++) values.push(valueOf(col, kept[v].row));
          var opts = {
            columnLabel: col.label,
            numeric: !kit().isPortColumn(col.label) && kit().isNumericColumn(values)
          };
          var direction = state.sortOrder === 'desc' ? -1 : 1;
          kept.sort(function (a, b) {
            var cmp = kit().compare(valueOf(col, a.row), valueOf(col, b.row), opts);
            // **同じ値のときは元の並びを保つ。** ここを入れないと、
            // 再描画のたびに同値の行が入れ替わって見える
            if (cmp === 0) return a.originalIndex - b.originalIndex;
            return cmp * direction;
          });
        }
      }

      if (kept.length === 0) {
        var emptyRow = document.createElement('tr');
        var emptyCell = document.createElement('td');
        emptyCell.setAttribute('colspan', String(columns.length));
        emptyCell.className = 'dbsext-table-empty';
        emptyCell.textContent = spec.emptyText || '条件に一致する行はありません。';
        emptyRow.appendChild(emptyCell);
        tbody.appendChild(emptyRow);
      } else {
        for (var r = 0; r < kept.length; r++) {
          var tr = document.createElement('tr');
          for (var k = 0; k < columns.length; k++) {
            var td = document.createElement('td');
            if (typeof columns[k].render === 'function') {
              // セルの中身を自前で作る（リンク・ボタン等）
              columns[k].render(td, kept[r].row);
            } else {
              // **必ず textContent。** APIの文字列からHTMLを作らない
              td.textContent = valueOf(columns[k], kept[r].row);
            }
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
      }

      // tbodyの再構築が終わった直後に呼ぶフック（省略可）。
      // 2026-08-12独立監査「絞り込み後、port-bulk-actions.jsの見出し一括選択
      // チェックボックスの状態(checked/indeterminate)が古いままになる」への対応。
      // tbody内の行を見て何かを同期したい呼び出し側（見出しチェックボックス等）が
      // 絞り込み・並替のたびに再同期できるようにする
      if (typeof spec.onRefresh === 'function') spec.onRefresh();
    }

    // --- 見出し ---
    for (var h = 0; h < columns.length; h++) {
      (function (columnIndex) {
        var th = document.createElement('th');
        var controls = kit().buildHeaderControls({
          columnLabel: columns[columnIndex].label,
          filterOptions: columns[columnIndex].filterOptions,
          sortMode: 'button',
          onSort: function () {
            if (state.sortColIndex === columnIndex) {
              state.sortOrder = state.sortOrder === 'asc' ? 'desc' : 'asc';
            } else {
              state.sortColIndex = columnIndex;
              state.sortOrder = 'asc';
            }
            updateSortIndicators();
            refresh();
          },
          onFilter: function (condition) {
            state.conditions[columnIndex] = condition;
            refresh();
          }
        });
        state.conditions[columnIndex] = controls.condition;
        if (initialState && initialState.conditions) {
          controls.syncFromState(initialState.conditions[columnIndex]);
        }
        controlsByColumn.push(controls);
        th.appendChild(controls.sortEl);
        th.appendChild(controls.filterWrap);
        headerRow.appendChild(th);
      })(h);
    }

    updateSortIndicators();
    thead.appendChild(headerRow);
    table.appendChild(thead);
    table.appendChild(tbody);
    container.appendChild(table);
    refresh();

    return { table: table, refresh: refresh, state: state };
  }

  D.customTable = {
    render: render
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT テーブル表示モジュール
 *
 * 目的: 一覧の見出し行を固定し、縦に長い表でも列名を見失わないようにする。
 *
 * ---------------------------------------------------------------------------
 * 実機実測でわかった Element Plus の構造（investigation/out/diag-tablewrap.json）
 * ---------------------------------------------------------------------------
 *
 *   div.el-table                     overflow:hidden      scrollW = clientW
 *     div.el-table__header-wrapper   overflow:hidden      scrollW = 3144
 *       table.el-table__header
 *     div.el-table__body-wrapper     overflow:hidden
 *       div.el-scrollbar
 *         div.el-scrollbar__wrap     overflow:auto        scrollW = 3144
 *           table.el-table__body
 *
 * 横スクロールを担っているのは .el-scrollbar__wrap であり、EP が JS で
 * ヘッダ側とスクロール位置を同期している。**ここに手を入れてはいけない。**
 *
 * 以前の実装は .el-table 自体を overflow:auto にし、内側のラッパーの overflow を
 * visible で潰していた。その結果、ヘッダは sticky で追随するのにボディは
 * body-wrapper の幅で止まり、**右へスクロールすると右側が白いまま**になった
 * （2026-08-07 に現場から報告された症状）。
 *
 * したがって現在の実装は、縦方向の高さを制限するだけに絞ってある。
 * EP 純正の .el-scrollbar__wrap が縦にスクロールし、その上にある
 * .el-table__header-wrapper は動かないので、sticky を使わずに見出しが固定される。
 * 横スクロールは EP のまま何も変えない。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var SCROLL_CLASS = 'dbsext-scroll';
  var STYLE_ID = 'dbsext-table-wrap-style';
  var MAX_HEIGHT = '62vh';
  var TOP_BAR_ATTR = 'data-dbsext-top-scrollbar';
  var vehicleLayoutHooksInstalled = false;

  function injectStyles() {
    if (typeof document === 'undefined' || !document.head) return;
    if (document.getElementById(STYLE_ID)) return;

    var css = [
      /* 表外枠: 最下部枠線を閉じ、直下の注記テキストや次要素との余白を確保 */
      '.el-table.' + SCROLL_CLASS + ' {',
      '  margin-bottom: 24px !important;',
      '  border-bottom: 1px solid #dcdfe6 !important;',
      '}',
      /* 縦の高さだけを制限する。横スクロールと overflow には一切触れない。 */
      '.el-table.' + SCROLL_CLASS + ' .el-scrollbar__wrap {',
      '  max-height: ' + MAX_HEIGHT + ' !important;',
      '}',

      /* 車両情報: ポータル外枠の高さ上限と内側のスクロール領域を揃える。 */
      '.el-table.' + SCROLL_CLASS + '[data-dbsext-vehicle-layout] {',
      '  height: var(--dbsext-vehicle-table-height) !important;',
      '  max-height: var(--dbsext-vehicle-table-height) !important;',
      '}',
      '.el-table.' + SCROLL_CLASS + '[data-dbsext-vehicle-layout] .el-scrollbar__wrap {',
      '  height: var(--dbsext-vehicle-body-height) !important;',
      '  max-height: var(--dbsext-vehicle-body-height) !important;',
      '}',

      /* 高さ制限が効かない構造（scrollbar が無い版）への保険。こちらも縦だけ。 */
      '.el-table.' + SCROLL_CLASS + ' > .el-table__body-wrapper:not(:has(.el-scrollbar)) {',
      '  max-height: ' + MAX_HEIGHT + ' !important;',
      '  overflow-y: auto;',
      '}',

      /* 見出しを少し目立たせる（固定されていることが分かるように） */
      '.el-table.' + SCROLL_CLASS + ' .el-table__header-wrapper {',
      '  background: #fafafa;',
      '}',

      /* --- 横スクロールバーを常時見えるようにする -----------------------------
         **なぜ今まで実機で出なかったか（2026-08-09 に原因特定）**

         Element Plus は `.el-scrollbar__wrap` に **標準プロパティ
         `scrollbar-width: none`** を指定してネイティブのバーを消している。
         Chrome は**標準プロパティが指定されていると `::-webkit-scrollbar` の
         指定を丸ごと無視する**（本機は Chromium 148。`CSS.supports` で確認済み）。

         そのため `::-webkit-scrollbar { height: 10px }` だけを書いても効かない。
         モックには `scrollbar-width: none` が無かったので、
         **モックでは出るのに実機では出ない**という食い違いになっていた。

         対処: **標準プロパティで上書きする。** webkit 側は古い環境への保険として残す。

         なぜ常時表示が要るか: 画面幅は利用者ごとに違う。
         ポータルの body には `min-width: 1900px` が入っており、
         1900px 未満の画面では**ページ全体が横スクロールする**（実測）。
         狭い画面の利用者にとって、横スクロールは日常的な操作である。
         「自分の画面で収まったから不要」と判断してはいけない。
      ------------------------------------------------------------------------ */
      '.el-table.' + SCROLL_CLASS + ' .el-scrollbar__wrap {',
      '  scrollbar-width: auto !important;',      /* none を打ち消す。これが本命 */
      '  scrollbar-color: #8a9099 #e8e8e8 !important;',  /* つまみ / 溝 */
      '}',
      /* 以下は標準プロパティ非対応の環境向けの保険 */
      '.el-table.' + SCROLL_CLASS + ' .el-scrollbar__wrap::-webkit-scrollbar {',
      '  display: block !important;',
      '  width: 12px;',
      '  height: 12px;',
      '}',
      '.el-table.' + SCROLL_CLASS + ' .el-scrollbar__wrap::-webkit-scrollbar-track {',
      '  background: #e8e8e8;',
      '  border-radius: 5px;',
      '}',
      '.el-table.' + SCROLL_CLASS + ' .el-scrollbar__wrap::-webkit-scrollbar-thumb {',
      '  background: #a0a0a0;',
      '  border-radius: 5px;',
      '  border: 2px solid #e8e8e8;',
      '}',
      '.el-table.' + SCROLL_CLASS + ' .el-scrollbar__wrap::-webkit-scrollbar-thumb:hover {',
      '  background: #707070;',
      '}',
      '.el-table.' + SCROLL_CLASS + ' .el-scrollbar__wrap::-webkit-scrollbar-corner {',
      '  background: #e8e8e8;',
      '}',

      /* --- 自前表のスクロール領域にも同じバーを出す --------------------------
         従来ここは `.el-table` 起点だけで書かれていたため、
         **ビーコン一覧・問題申告一覧（拡張）には横スクロールバーが付いていなかった**。
         自前表は `[data-dbsext-table-scroll]` を持つ（skin.js が overflow を与える）。
         同じ配色・同じ太さにして、どの表でも操作感を揃える。
      ---------------------------------------------------------------------- */
      '[data-dbsext-table-scroll] {',
      '  scrollbar-width: auto !important;',
      '  scrollbar-color: #8a9099 #e8e8e8 !important;',
      '}',
      '[data-dbsext-table-scroll]::-webkit-scrollbar {',
      '  display: block !important;',
      '  width: 12px;',
      '  height: 12px;',
      '}',
      '[data-dbsext-table-scroll]::-webkit-scrollbar-track {',
      '  background: #e8e8e8;',
      '  border-radius: 5px;',
      '}',
      '[data-dbsext-table-scroll]::-webkit-scrollbar-thumb {',
      '  background: #a0a0a0;',
      '  border-radius: 5px;',
      '  border: 2px solid #e8e8e8;',
      '}',
      '[data-dbsext-table-scroll]::-webkit-scrollbar-thumb:hover {',
      '  background: #707070;',
      '}',

      /* 見出しの上に置く操作用の帯。常に見える横スクロールバー */
      '.el-table.' + SCROLL_CLASS + ' .dbsext-top-scrollbar {',
      '  overflow-x: auto;',
      '  overflow-y: hidden;',
      '  scrollbar-width: auto;',
      '  scrollbar-color: #8a9099 #e8e8e8;',
      '}',
      '.el-table.' + SCROLL_CLASS + ' .dbsext-top-scrollbar > div {',
      '  height: 1px;',
      '}',
      '.el-table.' + SCROLL_CLASS + ' .dbsext-top-scrollbar::-webkit-scrollbar {',
      '  display: block !important;',
      '  height: 12px;',
      '}',
      '.el-table.' + SCROLL_CLASS + ' .dbsext-top-scrollbar::-webkit-scrollbar-track {',
      '  background: #e8e8e8;',
      '  border-radius: 6px;',
      '}',
      '.el-table.' + SCROLL_CLASS + ' .dbsext-top-scrollbar::-webkit-scrollbar-thumb {',
      '  background: #8a9099;',
      '  border-radius: 6px;',
      '}',

      /* EP 自前のスクロールバー（細い・hover時のみ）を隠す */
      '.el-table.' + SCROLL_CLASS + ' .el-scrollbar__bar {',
      '  display: none !important;',
      '}'
    ].join('\n');

    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.setAttribute('data-dbsext-skin', '1');
    style.textContent = css;
    document.head.appendChild(style);
  }

  
  // ローディングオーバーレイによるクラス消失を防止

  /**
   * 見出しの**上**に横スクロールバーを置く。
   *
   * 現場からの指摘:
   *   「横スクロールバーが、表の一番下まで到達しないと見えない。常に見えるようにしてほしい。
   *     見出し列の上につけれればいいかも」
   *
   * そのとおりで、EP のスクロールバーは**スクロール領域の下端**にある。
   * 表は縦にも長く高さを 62vh に制限しているため、
   * **縦に一番下まで送らないと横バーが視界に入らない**。
   * 横に隠れた列があること自体に気づけない。
   *
   * 対処: 見出しの上に「操作用の細い帯」を置き、本体と**双方向に同期**させる。
   * 帯の中身は幅を合わせただけの空要素で、これを横に送ると本体も動く。
   *
   * **本体側の overflow には触らない**（触ると右側が描画されなくなる。table-wrap 冒頭の説明）。
   */
  function ensureTopScrollbar(table) {
    if (typeof document === 'undefined') return;
    // 車両情報の現行 Element Plus は内部DOMを再利用する。ここへ帯を挿入すると
    // 再描画時に見出し表が帯へ移され、行領域が0pxになることを実機で確認した。
    if (typeof location !== 'undefined' && /^\/vehicles\/?$/.test(location.pathname || '')) return;

    var wrap = table.querySelector('.el-scrollbar__wrap');
    var headerWrapper = table.querySelector('.el-table__header-wrapper');
    if (!wrap || !headerWrapper || !headerWrapper.parentNode) return;

    var bar = table.querySelector('[' + TOP_BAR_ATTR + ']');
    if (!bar) {
      bar = document.createElement('div');
      bar.setAttribute(TOP_BAR_ATTR, '1');
      bar.className = 'dbsext-top-scrollbar';
      var inner = document.createElement('div');
      inner.setAttribute('data-dbsext-top-scrollbar-inner', '1');
      bar.appendChild(inner);
      headerWrapper.parentNode.insertBefore(bar, headerWrapper);
    }

    var inner2 = bar.firstChild;
    if (!inner2) return;

    // 中身の幅を本体に合わせる（本体が広いときだけ帯が意味を持つ）
    var needed = wrap.scrollWidth;
    if (inner2.style.width !== needed + 'px') inner2.style.width = needed + 'px';
    bar.style.display = (needed > wrap.clientWidth) ? 'block' : 'none';

    // 表示列の切替やSPA再描画で wrap 自体が差し替わることがある。
    // 最初に見つけた wrap をクロージャへ固定すると、以後は古い領域しか動かせない。
    // bar 側から「現在の wrap」を参照し、差し替え後も同じ帯を使い続けられるようにする。
    bar.__dbsextWrap = wrap;
    bar.__dbsextHeaderWrapper = headerWrapper;

    if (!bar.__dbsextScrollHooked) {
      bar.__dbsextScrollHooked = true;
      bar.setAttribute('data-dbsext-synced', '1');
      bar.addEventListener('scroll', function () {
        var currentWrap = bar.__dbsextWrap;
        if (!currentWrap || bar.__dbsextSyncing) return;
        bar.__dbsextSyncing = true;
        currentWrap.scrollLeft = bar.scrollLeft;
        var currentHeader = bar.__dbsextHeaderWrapper;
        if (currentHeader) currentHeader.scrollLeft = bar.scrollLeft;
        bar.__dbsextSyncing = false;
      });
    }

    if (wrap.__dbsextTopBar !== bar) {
      wrap.__dbsextTopBar = bar;
      wrap.addEventListener('scroll', function () {
        if (bar.__dbsextSyncing) return;
        bar.__dbsextSyncing = true;
        bar.scrollLeft = wrap.scrollLeft;
        var currentHeader = bar.__dbsextHeaderWrapper;
        if (currentHeader) currentHeader.scrollLeft = wrap.scrollLeft;
        bar.__dbsextSyncing = false;
      });
    }

    headerWrapper.scrollLeft = wrap.scrollLeft;
  }

  /**
   * 列幅変更後に上部バーを再計測する。
   * CSSの追加・削除は同期的でも、Element Plus が同じターンの後で幅を書き戻すため、
   * 直後と次のタスクの2回測る。
   */
  function refreshTopScrollbar(table) {
    if (!table) return;
    ensureTopScrollbar(table);
    if (typeof setTimeout === 'function') {
      setTimeout(function () { ensureTopScrollbar(table); }, 0);
    }
  }

  function fitVehicleTable(table) {
    if (typeof location === 'undefined' || location.pathname !== '/vehicles'
        || typeof window === 'undefined' || !table.getBoundingClientRect) return;
    var wrap = table.querySelector('.el-scrollbar__wrap');
    var header = table.querySelector('.el-table__header-wrapper');
    if (!wrap || !header || !table.style || !table.setAttribute) return;

    // ポータルの元の上限はインライン指定なので、拡張CSSで上書きしても参照できる。
    var portalCap = parseFloat(table.style.maxHeight) || 0;
    var viewportTop = table.getBoundingClientRect().top;
    // スクロール後の getBoundingClientRect().top は画面上の位置になる。
    // そのまま使うと再適用時に表高が変わり、外側のスクロール位置が跳ねる。
    var top = viewportTop;
    for (var ancestor = table.parentElement; ancestor; ancestor = ancestor.parentElement) {
      top += ancestor.scrollTop || 0;
    }
    // 開いている操作欄の高さを引き、3欄を畳んだときの表の位置を基準にする。
    // 開閉のたびに表高まで縮めると、ページ下に大きな空白が生じる。
    var expandedAbove = 0;
    var sections = document.querySelectorAll('.el-collapse-item');
    for (var i = 0; i < sections.length; i++) {
      var section = sections[i];
      var sectionHeader = section.querySelector('.el-collapse-item__header');
      if (!sectionHeader || section.getBoundingClientRect().top >= viewportTop) continue;
      var label = sectionHeader.textContent || '';
      if (label.indexOf('表示条件') === -1 && label.indexOf('一括車両状態変更') === -1 &&
          label.indexOf('一括車両操作') === -1) continue;
      expandedAbove += Math.max(0, section.getBoundingClientRect().height -
        sectionHeader.getBoundingClientRect().height);
    }
    var collapsedTop = Math.max(0, top - expandedAbove);
    var pager = document.querySelector('.el-pagination');
    var pagerHeight = pager ? pager.getBoundingClientRect().height : 40;
    var available = Math.max(0, window.innerHeight - collapsedTop - pagerHeight - 36);
    var requestedHeight = Math.max(portalCap, available);
    var topBar = table.querySelector('[' + TOP_BAR_ATTR + ']');
    var barHeight = topBar && topBar.style.display !== 'none'
      ? topBar.getBoundingClientRect().height : 0;
    var fixedHeight = header.getBoundingClientRect().height + barHeight;
    var bodyHeight = Math.min(window.innerHeight * 0.62,
      Math.max(0, requestedHeight - fixedHeight));
    // 行領域の上限を超えた分だけ外枠も縮め、内部の空白を残さない。
    var tableHeight = Math.min(requestedHeight, fixedHeight + bodyHeight);

    if (table.style.getPropertyValue('--dbsext-vehicle-table-height') !== tableHeight + 'px')
      table.style.setProperty('--dbsext-vehicle-table-height', tableHeight + 'px');
    if (table.style.getPropertyValue('--dbsext-vehicle-body-height') !== bodyHeight + 'px')
      table.style.setProperty('--dbsext-vehicle-body-height', bodyHeight + 'px');
    if (!table.hasAttribute('data-dbsext-vehicle-layout'))
      table.setAttribute('data-dbsext-vehicle-layout', '1');
  }

  
  function syncTableContainerHeight(table) {
    if (typeof window === 'undefined' || !table || !table.getBoundingClientRect) return;
    // 車両一覧(/vehicles)は fitVehicleTable が画面枠・開閉状態に合わせて独自計算するため除外
    if (table.hasAttribute && table.hasAttribute('data-dbsext-vehicle-layout')) return;
    if (typeof location !== 'undefined' && /^\/vehicles\/?$/.test(location.pathname || '')) return;

    var wrap = table.querySelector('.el-scrollbar__wrap');
    var header = table.querySelector('.el-table__header-wrapper');
    if (!wrap || !header || !table.style) return;

    var topBar = table.querySelector('[' + TOP_BAR_ATTR + ']');
    var barHeight = (topBar && topBar.style.display !== 'none')
      ? topBar.getBoundingClientRect().height : 0;
    var fixedHeight = header.getBoundingClientRect().height + barHeight;
    var bodyWrapper = table.querySelector('.el-table__body-wrapper');
    var bodyHeight = (bodyWrapper && typeof bodyWrapper.getBoundingClientRect === 'function')
      ? bodyWrapper.getBoundingClientRect().height : 0;
    var wrapHeight = (wrap && typeof wrap.getBoundingClientRect === 'function')
      ? wrap.getBoundingClientRect().height : 0;
    var scrollAreaHeight = Math.max(bodyHeight, wrapHeight);

    if (fixedHeight > 0 && scrollAreaHeight > 0) {
      var totalNeeded = Math.ceil(fixedHeight + scrollAreaHeight);
      var currentMaxH = parseFloat(table.style.maxHeight) || 0;
      var currentH = parseFloat(table.style.height) || 0;
      if (currentMaxH > 0 && currentMaxH < totalNeeded) {
        table.style.maxHeight = totalNeeded + 'px';
      }
      if (currentH > 0 && currentH < totalNeeded) {
        table.style.height = totalNeeded + 'px';
      }
    }
  }

function fitVehicleTables() {
    var tables = document.querySelectorAll('.el-table');
    for (var i = 0; i < tables.length; i++) {
      fitVehicleTable(tables[i]);
      syncTableContainerHeight(tables[i]);
    }
  }

  function installVehicleLayoutHooks() {
    if (vehicleLayoutHooksInstalled || typeof window === 'undefined'
        || !window.addEventListener || !document.addEventListener) return;
    vehicleLayoutHooksInstalled = true;
    window.addEventListener('resize', fitVehicleTables);
    document.addEventListener('click', function (event) {
      if (event.target && event.target.closest
          && event.target.closest('.el-collapse-item__header')) {
        setTimeout(fitVehicleTables, 500); // Element Plus の開閉アニメーション後に測る
      }
    });
  }

  function observeTableClass(table) {
    // USER_SCRIPT worldではMutationObserverのNode型不一致が起き得る。
    // MAIN worldから通知されるcore再適用でクラスを復元するため直接監視しない。
    if (D.platform && D.platform.isUserScript) return;
    const observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (mutation.type === 'attributes' && mutation.attributeName === 'class') {
          if (!table.classList.contains(SCROLL_CLASS)) {
            table.classList.add(SCROLL_CLASS);
          }
        }
      });
    });

    // core.js と同じ理由の防御（別タブで開いたときに実機で確認された例外）。
    // ここが失敗しても致命的ではない。すでに SCROLL_CLASS は付与済みなので
    // 見た目はそのまま出る。**クラス監視だけを諦める。**
    try {
      observer.observe(table, { attributes: true, attributeFilter: ['class'] });
    } catch (e) {
      if (D.core && typeof D.core.log === 'function') {
        D.core.log('table-wrap: クラス監視の開始に失敗: ' + (e && e.message ? e.message : e), true);
      }
    }
  }

  D.tableWrap = {
    SCROLL_CLASS: SCROLL_CLASS,

    refresh: refreshTopScrollbar,

    apply: function () {
      if (typeof document === 'undefined') return;

      injectStyles();
      installVehicleLayoutHooks();

      var tables = document.querySelectorAll('.el-table');
      if (!tables || tables.length === 0) return;

      for (var t = 0; t < tables.length; t++) {
        var table = tables[t];

        // 幅は列の出し入れやリサイズで変わるので、**毎回**合わせ直す
        refreshTopScrollbar(table);

        var headerTable = table.querySelector('table.el-table__header');
        var bodyTable = table.querySelector('table.el-table__body');

        // **全家族に共通の目印。見た目のCSSはすべてこれを見る（skin.js）。**
        // ポータルの表は見出しとボディが別々の <table> なので、両方に付ける。
        //
        // **毎回付け直す。** SPAは外側の `.el-table` を残したまま内側の <table> だけを
        // 差し替えることがある。「初回だけ」にすると、差し替え後の表から目印が消え、
        // **その表だけ見た目が素に戻る**（この種の取りこぼしは過去に何度も出している）。
        //
        // **見出し表・ボディ表だけでなく、配下の <table> をすべて対象にする。**
        // 集約前のCSSは `.el-table th` という総当たりも持っていた。
        // 固定列版（`.el-table__fixed-*`）やフッタ表が現れたとき、
        // 2枚だけを見ていると**その表だけ配色が素に戻る**。
        var innerTables = table.querySelectorAll('table');
        for (var n = 0; n < innerTables.length; n++) {
          innerTables[n].setAttribute('data-dbsext-table', 'portal');
        }

        if (!table.classList.contains(SCROLL_CLASS) && headerTable && bodyTable) {
          table.classList.add(SCROLL_CLASS);
          observeTableClass(table);
          table.setAttribute('data-dbsext-wrap', '1');
        }
        // 見出しの見た目が確定してから高さを測る。
        fitVehicleTable(table);
        syncTableContainerHeight(table);
      }
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT ユーザサマリ・7会員区分ルーティングモジュール
 *
 * 画面内に表示されるユーザ識別番号（userUniqueCode）を安全に会員区分・ユーザーIDへ
 * 解決し、7会員区分に応じた正しいユーザ詳細画面へのリンクURLを提供する。
 *
 * 契約（docs/06-module-contract.md §6）および AGENTS.md 人間決裁例外2 の遵守:
 *   - POST先は完全一致文字列リテラル '/api/users' のみ。
  *   - リクエスト本文キーは実測済み固定ホワイトリスト10種のみ（実行時検証、違反時は即座に中断）。
 *   - 取得結果は完全一致した { userKind, userId } のみ保持し、氏名・電話・メール等は一切保持・ログ出力しない。
  *   - 同時実行上限（最大3並列）、拡張版1000件一覧の一意コード上限（最大1000件）、session cache（TTL 30分、negative cache対応）。
 *   - 世代管理と AbortController による画面遷移時の中断。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  // ---------------------------------------------------------------------------
  // 7会員区分の定義とルートマッピング
  // ---------------------------------------------------------------------------

  var USER_KINDS = {
    GENERAL: {
      displayName: '一般ユーザ',
      route: 'general', apiValue: 'general'
    },
    D_BARAI: {
      displayName: 'd払いユーザ',
      route: 'd-barai', apiValue: 'dBarai'
    },
    CORPORATE_CARD: {
      displayName: '法人カード専用ユーザ',
      route: 'corporate-card', apiValue: 'corporateCard'
    },
    MAAS: {
      displayName: 'MaaSユーザ',
      route: 'maas', apiValue: 'maas'
    },
    MAAS_ONEDAY_PASS: {
      displayName: 'MaaS1日パスユーザ',
      route: 'maas-oneday-pass', apiValue: 'maasOnedayPass'
    },
    CARD_PASS: {
      displayName: '窓口販売パスユーザ',
      route: 'card-pass', apiValue: 'cardPass'
    },
    CONVENIENCE_PASS: {
      displayName: 'コンビニパスユーザ',
      route: 'convenience-pass', apiValue: 'conveniencePass'
    },
    MAINTENANCE: {
      displayName: '集配ユーザ',
      route: 'maintenance', apiValue: 'maintenance'
    }
  };

  // 照会の決定的な順序
  var USER_KIND_ORDER = [
    'GENERAL',
    'D_BARAI',
    'CORPORATE_CARD',
    'MAAS',
    'MAAS_ONEDAY_PASS',
    'CARD_PASS',
    'CONVENIENCE_PASS',
    'MAINTENANCE'
  ];

  // 許可されるリクエスト本文キーのホワイトリスト
  var ALLOWED_BODY_KEYS = [
    'areaIds',
    'firstName',
    'includeNeverUsedUsers',
    'mailAddress',
    'phoneNumber',
    'surName',
    'surname',
    'userId',
    'userKind',
    'userUniqueCode'
  ].sort();

  // ---------------------------------------------------------------------------
  // キャッシュと並行制御・世代管理の状態
  // ---------------------------------------------------------------------------

  // cacheMap: userUniqueCode -> { userKind, userId, notFound: boolean, expiry: number }
  var cacheMap = {};
  var CACHE_TTL_MS = 30 * 60 * 1000; // 30分 (session cache)。金沢の段階照会完了前に先頭結果を失効させない。
  var SESSION_CACHE_KEY = 'dbsext:user-summary:v1';
  var sessionCacheLoaded = false;

  // 1画面あたりの自動上限。ブックマークレットは従来どおり30件、
  // 拡張版は1000件一覧の全一意コードを最大1000件まで段階処理する。
  var MAX_AUTO_FETCH_PER_PAGE = 30;
  var MAX_EXTENSION_AUTO_FETCH_PER_PAGE = 1000;
  var pageRequestedCodes = {};

  // 並行度制御（最大3並列）
  var MAX_CONCURRENT_FETCH = 3;
  var activeFetchCount = 0;
  var fetchQueue = []; // [{ task: Function, resolve: Function, reject: Function }]

  // Dedupe (同一コードに対する進行中Promiseの共有)
  var inflightPromises = {};

  // 世代管理と AbortController
  var currentGeneration = 0;
  var activeAbortControllers = [];
  var lastContextKey = null;

  function log(message, isError) {
    if (D.core && typeof D.core.log === 'function') {
      D.core.log('[userSummary] ' + message, isError);
    }
  }

  function getAutoFetchLimit() {
    var platform = D.platform;
    if (platform && (platform.kind === 'extension' || platform.isUserScript)) {
      return MAX_EXTENSION_AUTO_FETCH_PER_PAGE;
    }
    return MAX_AUTO_FETCH_PER_PAGE;
  }

  // ---------------------------------------------------------------------------
  // バリデーション関数群
  // ---------------------------------------------------------------------------

  function isValidUserUniqueCode(code) {
    if (!code || typeof code !== 'string') return false;
    return /^USER:[A-Za-z0-9:_-]{1,256}$/.test(code.trim());
  }

  function isValidUserKind(kind) {
    if (!kind || typeof kind !== 'string') return false;
    return Object.prototype.hasOwnProperty.call(USER_KINDS, kind);
  }

  function isValidAreaId(id) {
    if (!id || typeof id !== 'string') return false;
    return /^AREA:[A-Za-z0-9:_-]{1,256}$/.test(id.trim());
  }

  function validateRequestBodyKeys(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    var keys = Object.keys(body).sort();
    if (keys.length !== ALLOWED_BODY_KEYS.length) return false;
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] !== ALLOWED_BODY_KEYS[i]) return false;
    }
    return true;
  }

  function validateResponseShape(data) {
    if (!data || typeof data !== 'object') return false;
    if (!Array.isArray(data.items)) return false;
    if (!data.pagination || typeof data.pagination !== 'object' || Array.isArray(data.pagination)) return false;
    return true;
  }

  // ---------------------------------------------------------------------------
  // API 通信と最小保持
  // ---------------------------------------------------------------------------

  /**
   * 1つの userKind について POST /api/users を発行し、
   * 完全一致レコード { userKind, userId } があれば返す。
   */
  function fetchUserByKind(userUniqueCode, userKind, selectedAreaId, signal) {
    if (!isValidUserUniqueCode(userUniqueCode) || !USER_KINDS[userKind] || !isValidAreaId(selectedAreaId)) {
      return Promise.resolve(null);
    }

    var bodyPayload = {
      userKind: USER_KINDS[userKind].apiValue,
      userId: '',
      userUniqueCode: userUniqueCode,
      includeNeverUsedUsers: true,
      firstName: '',
      surname: '',
      surName: '',
      mailAddress: '',
      phoneNumber: '',
      areaIds: [selectedAreaId.trim()]
    };

    if (!validateRequestBodyKeys(bodyPayload)) {
      log('不正なリクエスト本文キーを検出したため送信を中止しました', true);
      return Promise.resolve(null);
    }

    return fetch('/api/users', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      credentials: 'include',
      body: JSON.stringify(bodyPayload),
      signal: signal
    })
      .then(function (res) {
        if (!res.ok) {
          throw new Error('HTTP ' + res.status);
        }
        return res.json();
      })
      .then(function (data) {
        if (!validateResponseShape(data)) {
          log('不正なレスポンス構造を検出しました', true);
          return null;
        }

        var items = data.items;
        for (var i = 0; i < items.length; i++) {
          var item = items[i];
          if (item && item.userUniqueCode === userUniqueCode && item.userKind === USER_KINDS[userKind].apiValue) {
            // 最小保持の原則: userKind と userId だけを取り出し、他の属性（氏名等）は保持しない
            return {
              userKind: userKind,
              userId: (item.userId !== undefined && item.userId !== null) ? String(item.userId) : ''
            };
          }
        }
        return null; // 一致なし
      })
      .catch(function (err) {
        if (err && err.name === 'AbortError') {
          return null;
        }
        log('ユーザ照会エラー (' + userKind + '): ' + (err && err.message ? err.message : err), true);
        return null;
      });
  }

  // ---------------------------------------------------------------------------
  // キューイングと並行度制御（最大3並列）
  // ---------------------------------------------------------------------------

  function pumpQueue() {
    while (activeFetchCount < MAX_CONCURRENT_FETCH && fetchQueue.length > 0) {
      var item = fetchQueue.shift();
      activeFetchCount++;
      (function (taskItem) {
        Promise.resolve().then(taskItem.task)
          .then(function (res) {
            activeFetchCount--;
            pumpQueue();
            taskItem.resolve(res);
          })
          .catch(function (err) {
            activeFetchCount--;
            pumpQueue();
            taskItem.reject(err);
          });
      })(item);
    }
  }

  function enqueueFetch(taskFn) {
    return new Promise(function (resolve, reject) {
      fetchQueue.push({
        task: taskFn,
        resolve: resolve,
        reject: reject
      });
      pumpQueue();
    });
  }

  // ---------------------------------------------------------------------------
  // セッションキャッシュ管理
  // ---------------------------------------------------------------------------

  function getSessionStorage() {
    try {
      return global.sessionStorage || null;
    } catch (e) {
      return null;
    }
  }

  function loadSessionCache() {
    if (sessionCacheLoaded) return;
    sessionCacheLoaded = true;
    var storage = getSessionStorage();
    if (!storage) return;
    try {
      var parsed = JSON.parse(storage.getItem(SESSION_CACHE_KEY) || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      var now = Date.now();
      var keys = Object.keys(parsed);
      for (var i = 0; i < keys.length; i++) {
        var code = keys[i];
        var entry = parsed[code];
        if (!isValidUserUniqueCode(code) || !entry || typeof entry !== 'object' ||
            typeof entry.expiry !== 'number' || entry.expiry <= now) continue;
        if (entry.notFound === true) {
          cacheMap[code] = { notFound: true, expiry: entry.expiry };
        } else if (isValidUserKind(entry.userKind) && typeof entry.userId === 'string') {
          cacheMap[code] = {
            userKind: entry.userKind,
            userId: entry.userId,
            notFound: false,
            expiry: entry.expiry
          };
        }
      }
    } catch (e) {}
  }

  function persistSessionCache() {
    var storage = getSessionStorage();
    if (!storage) return;
    try {
      storage.setItem(SESSION_CACHE_KEY, JSON.stringify(cacheMap));
    } catch (e) {}
  }

  function getFromCache(userUniqueCode) {
    loadSessionCache();
    var entry = cacheMap[userUniqueCode];
    if (!entry) return null;
    if (Date.now() > entry.expiry) {
      delete cacheMap[userUniqueCode];
      persistSessionCache();
      return null;
    }
    return entry;
  }

  function putToCache(userUniqueCode, summaryOrNull) {
    var now = Date.now();
    if (summaryOrNull && summaryOrNull.userKind) {
      cacheMap[userUniqueCode] = {
        userKind: summaryOrNull.userKind,
        userId: summaryOrNull.userId || '',
        notFound: false,
        expiry: now + CACHE_TTL_MS
      };
    } else {
      // negative cache
      cacheMap[userUniqueCode] = {
        notFound: true,
        expiry: now + CACHE_TTL_MS
      };
    }
    persistSessionCache();
  }

  function clearCache() {
    cacheMap = {};
    sessionCacheLoaded = true;
    var storage = getSessionStorage();
    try {
      if (storage) storage.removeItem(SESSION_CACHE_KEY);
    } catch (e) {}
  }

  // ---------------------------------------------------------------------------
  // 世代管理と中断
  // ---------------------------------------------------------------------------

  function abortAllPending() {
    for (var i = 0; i < activeAbortControllers.length; i++) {
      try {
        activeAbortControllers[i].abort();
      } catch (e) {}
    }
    activeAbortControllers = [];
    var queued = fetchQueue;
    fetchQueue = [];
    for (var q = 0; q < queued.length; q++) {
      try { queued[q].resolve(null); } catch (e2) {}
    }
    inflightPromises = {};
  }

  function resetGeneration() {
    currentGeneration++;
    abortAllPending();
    pageRequestedCodes = {};
  }

  function getContextKey() {
    var path = (typeof location !== 'undefined' && location.pathname) ? location.pathname : '';
    return path + '|' + (getSelectedAreaId() || '');
  }

  function syncContext() {
    var nextKey = getContextKey();
    if (lastContextKey === null) {
      lastContextKey = nextKey;
      return false;
    }
    if (lastContextKey !== nextKey) {
      lastContextKey = nextKey;
      // areaIds が検索条件に含まれるため、別エリアのpositive/negative cacheを持ち越さない。
      clearCache();
      resetGeneration();
      return true;
    }
    return false;
  }

  function resetForTest() {
    clearCache();
    resetGeneration();
    lastContextKey = null;
  }

  // ---------------------------------------------------------------------------
  // URL 生成・ヘルパー
  // ---------------------------------------------------------------------------

  function getSelectedAreaId() {
    if (typeof location === 'undefined') return null;
    var search = location.search;
    if (!search && location.href) {
      var qIdx = location.href.indexOf('?');
      if (qIdx !== -1) {
        search = location.href.substring(qIdx);
        var hIdx = search.indexOf('#');
        if (hIdx !== -1) search = search.substring(0, hIdx);
      }
    }
    if (!search) return null;
    var match = /[?&]selected-area-id=([^&#]*)/.exec(search);
    if (!match) return null;
    var decoded = '';
    try {
      decoded = decodeURIComponent(match[1]);
    } catch (e) {
      return null;
    }
    return isValidAreaId(decoded) ? decoded : null;
  }

  function getUserKindDisplayName(userKind) {
    if (!isValidUserKind(userKind)) return null;
    return USER_KINDS[userKind].displayName;
  }

  function getUserKindRoute(userKind) {
    if (!isValidUserKind(userKind)) return null;
    return USER_KINDS[userKind].route;
  }

  /**
   * 会員区分とユーザ識別番号、エリアIDから詳細画面URLを構築する。
   * 入力が不正または未知区分の場合は null (fail-closed)。
   */
  function buildUserDetailUrl(userKind, userUniqueCode, selectedAreaId) {
    if (!isValidUserKind(userKind) || !isValidUserUniqueCode(userUniqueCode) || !isValidAreaId(selectedAreaId)) {
      return null;
    }
    var route = USER_KINDS[userKind].route;
    return '/users/' + route + '/' + userUniqueCode.trim() +
      '?selected-area-id=' + encodeURIComponent(selectedAreaId.trim());
  }

  // ---------------------------------------------------------------------------
  // サマリ解決オーケストレーション
  // ---------------------------------------------------------------------------

  /**
   * ユーザ識別番号に対応する会員区分・ユーザーIDを照会する。
   * 7区分を決定的な順序で照会し、最初に見つかった時点で終了する。
   */
  function fetchSummary(userUniqueCode, options) {
    if (!isValidUserUniqueCode(userUniqueCode)) {
      return Promise.resolve(null);
    }
    userUniqueCode = userUniqueCode.trim();
    var selectedAreaId = getSelectedAreaId();
    if (!selectedAreaId) return Promise.resolve(null);

    var cached = getFromCache(userUniqueCode);
    if (cached) {
      if (cached.notFound) return Promise.resolve(null);
      return Promise.resolve({
        userKind: cached.userKind,
        userId: cached.userId
      });
    }

    // 1画面自動上限チェック
    var opts = options || {};
    if (!opts.force) {
      var requestedCount = Object.keys(pageRequestedCodes).length;
      if (!pageRequestedCodes[userUniqueCode]) {
        if (requestedCount >= getAutoFetchLimit()) {
          return Promise.resolve(null); // 上限到達時はスキップ
        }
        pageRequestedCodes[userUniqueCode] = true;
      }
    }

    // Dedupe
    if (inflightPromises[userUniqueCode]) {
      return inflightPromises[userUniqueCode];
    }

    var gen = currentGeneration;
    var abortCtrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    if (abortCtrl) {
      activeAbortControllers.push(abortCtrl);
    }

    var promise = new Promise(function (resolve) {
      var kindIndex = 0;

      function tryNextKind() {
        if (gen !== currentGeneration) {
          resolve(null);
          return;
        }

        if (kindIndex >= USER_KIND_ORDER.length) {
          // 7区分すべて試して一致なし
          putToCache(userUniqueCode, null);
          resolve(null);
          return;
        }

        var kind = USER_KIND_ORDER[kindIndex++];
        var signal = abortCtrl ? abortCtrl.signal : null;

        enqueueFetch(function () {
          if (gen !== currentGeneration || (signal && signal.aborted)) {
            return Promise.resolve(null);
          }
          return fetchUserByKind(userUniqueCode, kind, selectedAreaId, signal);
        }).then(function (result) {
          if (gen !== currentGeneration) {
            resolve(null);
            return;
          }
          if (result && result.userKind) {
            putToCache(userUniqueCode, result);
            resolve(result);
            return;
          }
          // 一致がなければ次の区分へ
          tryNextKind();
        }).catch(function () {
          return tryNextKind();
        });
      }

      tryNextKind();
    }).finally(function () {
      // 旧世代のfinallyが、同じコードで開始済みの新世代Promiseを消さない。
      if (inflightPromises[userUniqueCode] === promise) {
        delete inflightPromises[userUniqueCode];
      }
      if (abortCtrl) {
        var idx = activeAbortControllers.indexOf(abortCtrl);
        if (idx !== -1) activeAbortControllers.splice(idx, 1);
      }
    });

    inflightPromises[userUniqueCode] = promise;
    return promise;
  }

  /**
   * 画面内に現れた userUniqueCode 群を一括照会する
   * (ブックマークレット30件、拡張版1000件。同時実行は常に最大3件)。
   * コールバック callback(code, summaryOrNull) で結果を都度通知。
   */
  function requestSummaries(codes, callback, options) {
    if (!Array.isArray(codes) || codes.length === 0) return;

    var gen = currentGeneration;
    var opts = options || {};

    for (var i = 0; i < codes.length; i++) {
      var code = codes[i];
      if (!isValidUserUniqueCode(code)) continue;
      code = code.trim();

      var cached = getFromCache(code);
      if (cached) {
        if (typeof callback === 'function') {
          try {
            callback(code, cached.notFound ? null : { userKind: cached.userKind, userId: cached.userId });
          } catch (e) {}
        }
        continue;
      }

      (function (targetCode) {
        fetchSummary(targetCode, opts).then(function (result) {
          if (gen === currentGeneration && typeof callback === 'function') {
            try {
              callback(targetCode, result);
            } catch (e) {}
          }
        });
      })(code);
    }
  }

  // ---------------------------------------------------------------------------
  // 公開オブジェクト
  // ---------------------------------------------------------------------------

  D.userSummary = {
    apply: syncContext,
    USER_KINDS: USER_KINDS,
    USER_KIND_ORDER: USER_KIND_ORDER,
    isValidUserUniqueCode: isValidUserUniqueCode,
    isValidUserKind: isValidUserKind,
    isValidAreaId: isValidAreaId,
    getSelectedAreaId: getSelectedAreaId,
    getUserKindDisplayName: getUserKindDisplayName,
    getUserKindRoute: getUserKindRoute,
    buildUserDetailUrl: buildUserDetailUrl,
    fetchSummary: fetchSummary,
    requestSummaries: requestSummaries,
    clearCache: clearCache,
    resetGeneration: resetGeneration,
    syncContext: syncContext,
    resetForTest: resetForTest,
    _resetForTest: resetForTest,
    abortAllPending: abortAllPending,
    _getCacheMap: function () { loadSessionCache(); return cacheMap; },
    _getGeneration: function () { return currentGeneration; }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 金沢エリア法人請求書・利用明細書 一括PDF発行モジュール
 *
 * 目的:
 *   金沢エリア単独選択時のみ、既定様式（利用明細書・請求書(法人会員）.xlsx）に準拠した
 *   「御請求書（頭紙）」および「利用明細書」を全法人一括（および個別・複数選択）で
 *   ブラウザ印刷・PDF保存可能にする。
 *
 * 契約（docs/06-module-contract.md §6）の遵守:
 *   - 金沢エリア単独選択時のみボタンを表示（fail-closed）。
 *   - POSTは '/api/invoices/corporate/charge-settlement/job' のみ（WRITE_EXCEPTIONS）。
 *   - 生成するDOM要素は自前UI分類に登録し、// dbsext:own-ui を付与。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var KANAZAWA_AREA_ID = 'AREA:01KY4M9DXHZ0KR4AY8KF4G16WX-t';
  var BUTTON_ATTR = 'data-dbsext-corporate-invoices-btn';
  var MODAL_ATTR = 'data-dbsext-corporate-invoices-modal';

  var LOGO_DATA_URI = 'data:image/png;base64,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';
  var SEAL_DATA_URI = 'data:image/png;base64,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';
  var STORAGE_KEY_EXCLUDED = 'dbsext_invoice_excluded_corps';
  var STORAGE_KEY_DIRECT_DEBIT = 'dbsext_invoice_direct_debit_corps';

  function log(msg, isError) {
    if (typeof console === 'undefined') return;
    var fn = isError ? console.error : console.log;
    fn('[DBSEXT:corporate-invoices] ' + msg);
  }

  function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatMoney(num) {
    var n = Number(num) || 0;
    return n.toLocaleString('ja-JP');
  }

  function formatDateTime(ts) {
    if (!ts) return '-';
    var s = String(ts).replace('T', ' ');
    var parts = s.split(':');
    if (parts.length >= 2) {
      return parts[0].replace(/-/g, '/') + ' ' + parts[1].slice(-2) + ':' + (parts[2] ? parts[2].slice(0,2) : '00');
    }
    return s;
  }

  // '2026-08-17T09:31:36' -> '2026/08/17 09:31'
  function formatYmdHm(ts) {
    if (!ts) return '-';
    var s = String(ts).replace('T', ' ');
    var m = /^(\d{4})[-/](\d{2})[-/](\d{2})\s+(\d{2}):(\d{2})/.exec(s);
    if (m) {
      return m[1] + '/' + m[2] + '/' + m[3] + ' ' + m[4] + ':' + m[5];
    }
    return s.slice(0, 16).replace(/-/g, '/');
  }

  function getDetailPrice(rec) {
    var rawTax = rec.taxIncludedPrice != null ? Number(rec.taxIncludedPrice) :
                 (rec.taxIncludedTotalPrice != null ? Number(rec.taxIncludedTotalPrice) :
                 (rec.taxPrice != null ? Number(rec.taxPrice) : 0));
    return Math.round(rawTax / 1.1); // 税抜
  }

  function cleanUserId(rawId) {
    if (!rawId || rawId === '-') return '-';
    var s = String(rawId).trim();
    if (s.indexOf('USERID:') === 0) {
      return s.substring(7);
    }
    if (s.indexOf('USER:') === 0) {
      return s.substring(5);
    }
    return s;
  }

  function renderUserIdCell(uid) {
    if (!uid || uid === '-') return '-';
    var len = uid.length;
    if (len >= 25) {
      // 列幅18%（約118px）に拡張されたため、文字サイズ8.2pxをそのまま維持しつつ、末尾文字（-t, -o等）が絶対に切れないようscaleX(0.75)で完全収容
      return '<div style="display: inline-block; font-size: 8.2px; font-family: Arial, sans-serif; letter-spacing: -0.15px; transform: scaleX(0.75); transform-origin: left center; white-space: nowrap;">' + escapeHtml(uid) + '</div>';
    }
    if (len >= 18) {
      return '<div style="display: inline-block; font-size: 8.8px; font-family: Arial, sans-serif; letter-spacing: -0.1px; transform: scaleX(0.88); transform-origin: left center; white-space: nowrap;">' + escapeHtml(uid) + '</div>';
    }
    if (len >= 12) {
      return '<span style="font-size: 9.0px;">' + escapeHtml(uid) + '</span>';
    }
    return '<span style="font-size: 9.8px;">' + escapeHtml(uid) + '</span>';
  }

  function renderPortCell(portName) {
    if (!portName || portName === '-') return '-';
    var len = portName.length;
    if (len >= 22) {
      return '<span style="font-size: 7px; letter-spacing: -0.4px;">' + escapeHtml(portName) + '</span>';
    }
    if (len >= 18) {
      return '<span style="font-size: 7.5px; letter-spacing: -0.3px;">' + escapeHtml(portName) + '</span>';
    }
    if (len >= 14) {
      return '<span style="font-size: 8.2px; letter-spacing: -0.2px;">' + escapeHtml(portName) + '</span>';
    }
    if (len >= 10) {
      return '<span style="font-size: 9.5px;">' + escapeHtml(portName) + '</span>';
    }
    return '<span style="font-size: 10.5px;">' + escapeHtml(portName) + '</span>';
  }

  /**
   * 金沢エリアが単独選択されているかを判定する（fail-closed）
   */
  function isKanazawaAreaSelected() {
    if (typeof location === 'undefined') return false;

    // 1. URLクエリ selected-area-id の確認
    var search = location.search || '';
    if (!search && location.href) {
      var qIdx = location.href.indexOf('?');
      if (qIdx !== -1) {
        search = location.href.substring(qIdx);
        var hIdx = search.indexOf('#');
        if (hIdx !== -1) search = search.substring(0, hIdx);
      }
    }
    var m = /[?&]selected-area-id=([^&#]*)/.exec(search);
    if (m) {
      var aid = decodeURIComponent(m[1] || '');
      if (aid === KANAZAWA_AREA_ID) return true;
      return false;
    }

    // 2. 画面上のエリア選択表示から判定
    if (typeof document !== 'undefined') {
      var headerSelects = document.querySelectorAll('.el-select, select, header, .el-header');
      for (var i = 0; i < headerSelects.length; i++) {
        var txt = (headerSelects[i].textContent || '').trim();
        if (txt.indexOf('金沢') !== -1) {
          if (txt.indexOf('福井') === -1 && txt.indexOf('小松') === -1 && txt.indexOf('敦賀') === -1) {
            return true;
          }
        }
      }
    }

    return false;
  }

  function isEligiblePage() {
    if (typeof location === 'undefined') return false;
    var p = location.pathname || '';
    return p === '/charges-settlements' || p === '/charges-settlements/' ||
           p === '/corporate-clients' || p === '/corporate-clients/';
  }

  function fetchCorporateSettlementRecords(periodFrom, periodTo) {
    var payload = {
      searchPeriodFrom: periodFrom,
      searchPeriodTo: periodTo,
      areaId: KANAZAWA_AREA_ID
    };

    return fetch('/api/invoices/corporate/charge-settlement/job', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
      .then(function (res) {
        if (!res.ok) throw new Error('精算ジョブ開始に失敗しました: HTTP ' + res.status);
        return res.json();
      })
      .then(function (jobInfo) {
        var jobId = jobInfo.jobId;
        if (!jobId) throw new Error('ジョブIDが取得できませんでした');

        return new Promise(function (resolve, reject) {
          var attempts = 0;
          var maxAttempts = 15;

          function poll() {
            attempts++;
            fetch('/api/invoices/corporate/charge-settlement/job?jobId=' + encodeURIComponent(jobId))
              .then(function (r) { return r.json(); })
              .then(function (result) {
                var status = String(result.status || '').toUpperCase();
                if (status === 'COMPLETED') {
                  var dataList = result.dataList || [];
                  var allRecords = [];
                  for (var i = 0; i < dataList.length; i++) {
                    var recs = dataList[i].records || [];
                    for (var j = 0; j < recs.length; j++) {
                      var rec = recs[j];
                      if (rec.areaName === '金沢' || rec.areaId === KANAZAWA_AREA_ID) {
                        allRecords.push(rec);
                      }
                    }
                  }
                  resolve(allRecords);
                } else if (status === 'FAILED') {
                  reject(new Error(result.error || 'ジョブが失敗しました'));
                } else if (attempts >= maxAttempts) {
                  reject(new Error('ジョブ待機がタイムアウトしました'));
                } else {
                  setTimeout(poll, 2000);
                }
              })
              .catch(reject);
          }

          setTimeout(poll, 1500);
        });
      });
  }

  function fetchCorporateHistories(corporateId, dateFromStr, dateToStr) {
    // corporateId にはコロン ':'（例: CCOP:01KY...）が含まれる。
    // バックエンドAPIは encodeURIComponent で %3A に変換されると空配列を返す仕様のため、生のまま渡す。
    var url = '/api/corporate-clients/' + corporateId + '/histories?page=1&pageSize=500' +
      '&searchTargetDateFrom=' + encodeURIComponent(dateFromStr) +
      '&searchTargetDateTo=' + encodeURIComponent(dateToStr);

    return fetch(url)
      .then(function (res) {
        if (!res.ok) return [];
        return res.json();
      })
      .then(function (data) {
        return (data && data.items) ? data.items : [];
      })
      .catch(function () {
        return [];
      });
  }

  /**
   * 印刷プレビュー用HTMLを構築する
   */
  function buildPrintViewHtml(params) {
    var year = params.year;
    var month = params.month;
    var issueDate = params.issueDate;
    var corporations = params.corporations; // Array of { summary, histories }

    var lastDay = new Date(year, month, 0).getDate();
    var periodText = year + '.' + month + '.1～' + year + '.' + month + '.' + lastDay;
    var periodFullText = '（' + year + '年' + month + '月1日～' + year + '年' + month + '月' + lastDay + '日）';
    var itemTitle = '法人利用' + month + '月分';

    var html = [];
    html.push('<!DOCTYPE html>');
    html.push('<html lang="ja">');
    html.push('<head>');
    html.push('<meta charset="utf-8">');
    html.push('<title>シェアサイクルまちのり 法人請求書・利用明細書 (' + year + '年' + month + '月分)</title>');
    html.push('<style>');
    html.push('* { box-sizing: border-box; }');
    html.push('body { margin: 0; padding: 0; font-family: "Meiryo", "Hiragino Kaku Gothic ProN", sans-serif; color: #222; background: #eef2f5; }');

    // 画面専用ツールバー
    html.push('@media screen {');
    html.push('  .no-print-bar { position: sticky; top: 0; left: 0; right: 0; z-index: 10000; background: #1a3a60; color: #fff; padding: 8px 18px; display: flex; align-items: center; justify-content: space-between; box-shadow: 0 2px 8px rgba(0,0,0,0.25); }');
    html.push('  .no-print-bar .title { font-size: 15px; font-weight: bold; }');
    html.push('  .no-print-bar .controls { display: flex; gap: 12px; align-items: center; }');
    html.push('  .dropdown-wrap { position: relative; }');
    html.push('  .dropdown-btn { padding: 6px 14px; font-size: 13px; font-weight: bold; border-radius: 4px; border: 1px solid #ccc; background: white; color: #333; cursor: pointer; display: flex; align-items: center; gap: 6px; }');
    html.push('  .dropdown-panel { display: none; position: absolute; top: 100%; right: 0; margin-top: 6px; width: 340px; max-height: 480px; overflow-y: auto; background: white; color: #333; border-radius: 6px; box-shadow: 0 6px 20px rgba(0,0,0,0.25); border: 1px solid #ccc; padding: 10px; z-index: 10001; }');
    html.push('  .dropdown-panel.show { display: block; }');
    html.push('  .panel-header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #eee; padding-bottom: 8px; margin-bottom: 8px; font-size: 12px; }');
    html.push('  .panel-header a { color: #0088cc; text-decoration: none; cursor: pointer; font-weight: bold; margin-left: 8px; }');
    html.push('  .corp-check-item { display: flex; align-items: center; gap: 8px; padding: 6px 4px; border-bottom: 1px solid #f5f5f5; font-size: 13px; cursor: pointer; }');
    html.push('  .corp-check-item:hover { background: #f0f7ff; }');
    html.push('  .corp-check-item input { cursor: pointer; }');
    html.push('  .print-btn { padding: 6px 18px; font-size: 14px; font-weight: bold; border-radius: 4px; border: none; cursor: pointer; background: #0088cc; color: white; transition: 0.2s; }');
    html.push('  .print-btn:hover { background: #006699; }');
    html.push('  .sheet-container { display: flex; flex-direction: column; align-items: center; padding: 20px 0; }');
    html.push('  .sheet { background: white; width: 210mm; min-height: 297mm; padding: 16mm 18mm; margin-bottom: 25px; box-shadow: 0 4px 12px rgba(0,0,0,0.15); }');
    html.push('  [data-dbsext-upsell] { position: fixed !important; top: auto !important; bottom: 12px !important; right: 140px !important; left: auto !important; z-index: 2147483000 !important; }');
    html.push('}');

    // 印刷用CSS (A4厳密)
    html.push('@media print {');
    html.push('  @page { size: A4 portrait; margin: 12mm 14mm 12mm 14mm; }');
    html.push('  body { background: white; margin: 0; }');
    html.push('  .no-print-bar { display: none !important; }');
    html.push('  .sheet-container { display: block; padding: 0; }');
    html.push('  .sheet { width: 100%; min-height: auto; padding: 0; margin: 0; page-break-after: always; break-after: page; box-shadow: none; }');
    html.push('  .sheet:last-child { page-break-after: avoid; break-after: avoid; }');
    html.push('  table.detail-table tr { break-inside: avoid; page-break-inside: avoid; }');
    html.push('  table.detail-table thead { display: table-header-group; }');
    html.push('  [data-dbsext-upsell], [data-dbsext-original-view], [data-dbsext-launcher] { display: none !important; }');
    html.push('}');

    // 請求書・明細書共通スタイル
    html.push('.inv-header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 20px; }');
    html.push('.inv-title { font-size: 24px; font-weight: bold; letter-spacing: 4px; text-align: center; border-bottom: 2px solid #333; padding-bottom: 4px; margin-bottom: 22px; }');
    html.push('.inv-to { font-size: 18px; font-weight: bold; border-bottom: 1px solid #333; padding-bottom: 4px; display: inline-block; min-width: 250px; }');
    html.push('.inv-issuer { font-size: 12px; line-height: 1.5; text-align: right; }');
    html.push('.inv-total-box { margin: 18px 0; padding: 10px 15px; border: 2px solid #333; font-size: 15px; font-weight: bold; width: fit-content; min-width: 320px; }');
    html.push('.inv-total-val { font-size: 22px; font-weight: bold; margin-left: 15px; }');
    html.push('table.inv-table { width: 100%; border-collapse: collapse; margin-top: 15px; font-size: 13px; }');
    html.push('table.inv-table th, table.inv-table td { border: 1px solid #444; padding: 7px 10px; }');
    html.push('table.inv-table th { background: #f2f2f2; text-align: center; font-weight: bold; }');
    html.push('table.inv-table td.num { text-align: right; }');
    html.push('table.inv-table td.center { text-align: center; }');
    html.push('.bank-box { margin-top: 25px; padding: 12px 15px; border: 1px solid #888; font-size: 12px; line-height: 1.8; background: #fafafa; }');
    html.push('.bank-title { font-weight: bold; text-decoration: underline; margin-bottom: 4px; }');
    html.push('.detail-title { font-size: 20px; font-weight: bold; text-align: center; border-bottom: 2px solid #333; padding-bottom: 4px; margin-bottom: 16px; }');
    html.push('.detail-meta { display: flex; justify-content: space-between; margin-bottom: 12px; font-size: 14px; }');
    html.push('table.detail-table { width: 100%; border-collapse: collapse; font-size: 10.5px; margin-top: 8px; table-layout: fixed; }');
    html.push('table.detail-table th, table.detail-table td { border: 1px solid #666; padding: 4px 5px; height: 26px; }');
    html.push('table.detail-table th { background: #f0f0f0; text-align: center; font-size: 11px; }');
    html.push('table.detail-table td { white-space: nowrap; overflow: hidden; }');
    html.push('.note { margin-top: 8px; font-size: 11px; color: #555; }');
    html.push('</style>');
    html.push('</head>');
    html.push('<body>');

    // ツールバー（複数選択対応）
    html.push('<div class="no-print-bar">');
    html.push('  <div class="title">シェアサイクル まちのり 法人請求書・利用明細書 (' + year + '年' + month + '月分)</div>');
    html.push('  <div class="controls">');
    html.push('    <div class="dropdown-wrap">');
    html.push('      <button type="button" class="dropdown-btn" id="btnToggleDropdown">');
    html.push('        <span>📄 印刷対象: <strong id="selectedCountLabel">' + corporations.length + '</strong> / ' + corporations.length + '社</span> ▼');
    html.push('      </button>');
    html.push('      <div class="dropdown-panel" id="corpDropdownPanel">');
    html.push('        <div class="panel-header">');
    html.push('          <strong>印刷対象の選択</strong>');
    html.push('          <div>');
    html.push('            <a id="btnSelectAll">全選択</a>');
    html.push('            <a id="btnDeselectAll">全解除</a>');
    html.push('          </div>');
    html.push('        </div>');
    for (var i = 0; i < corporations.length; i++) {
      var curCorp = corporations[i];
      var cId = curCorp.summary.corporateId;
      var cName = curCorp.summary.corporateClientName;
      html.push('        <label class="corp-check-item">');
      html.push('          <input type="checkbox" class="corp-checkbox" data-corpid="' + escapeHtml(cId) + '" data-corpindex="' + i + '" checked>');
      html.push('          <span>' + escapeHtml(cName) + '</span>');
      html.push('        </label>');
    }
    html.push('      </div>');
    html.push('    </div>');
    html.push('    <div class="dropdown-wrap">');
    html.push('      <button type="button" class="dropdown-btn" id="btnToggleDebitDropdown">');
    html.push('        <span>🏦 口座振替: <strong id="debitCountLabel">0</strong>社</span> ▼');
    html.push('      </button>');
    html.push('      <div class="dropdown-panel" id="debitDropdownPanel">');
    html.push('        <div class="panel-header">');
    html.push('          <strong>口座振替事業者の選択</strong>');
    html.push('          <div>');
    html.push('            <a id="btnDebitSelectAll">全選択</a>');
    html.push('            <a id="btnDebitDeselectAll">全解除</a>');
    html.push('          </div>');
    html.push('        </div>');
    for (var di = 0; di < corporations.length; di++) {
      var dCorp = corporations[di];
      var dId = dCorp.summary.corporateId;
      var dName = dCorp.summary.corporateClientName;
      html.push('        <label class="corp-check-item">');
      html.push('          <input type="checkbox" class="debit-checkbox" data-corpid="' + escapeHtml(dId) + '" data-corpname="' + escapeHtml(dName) + '" data-corpindex="' + di + '">');
      html.push('          <span>' + escapeHtml(dName) + '</span>');
      html.push('        </label>');
    }
    html.push('      </div>');
    html.push('    </div>');
    html.push('    <button type="button" class="print-btn" id="btnPrint">🖨️ 印刷 (PDF保存)</button>');
    html.push('  </div>');
    html.push('</div>');

    html.push('<div class="sheet-container" id="sheetsWrap">');

    for (var cIdx = 0; cIdx < corporations.length; cIdx++) {
      var corp = corporations[cIdx];
      var s = corp.summary;
      var hList = corp.histories || [];

      // 利用明細から利用料金（税抜）の合計を計算
      var calculatedUsage = 0;
      for (var h = 0; h < hList.length; h++) {
        var hRec = hList[h];
        var hUsage = hRec.usage || {};
        if (hRec.invoiceItemName === '月額基本料' || (!hUsage.rentalPortName && !hUsage.rentalStartTs)) continue;
        calculatedUsage += getDetailPrice(hRec);
      }

      var users = Number(s.userCount) || 1;
      // システムAPIからの出力は税込（例: 基本料 2,750円）。
      // エクセルテンプレートの仕様に従い、個別明細はすべて税抜相当価格（÷1.1）に換算し、
      // 頭紙で小計（税抜）に対して消費税10%を足して税込合計請求額を算出する。
      var rawBasic = Number(s.basicCharge) || 0;
      var basicUnit = Math.round(rawBasic / 1.1); // 税抜単価（例: 2,500円）
      var basicTotal = basicUnit * users;         // 基本料金合計（税抜）
      var usage = calculatedUsage;                // 利用明細全行の税抜合計額

      var subtotal = basicTotal + usage;          // 小計（税抜）
      var tax = Math.floor(subtotal * 0.10);      // 消費税 10%（切り捨て）
      var grandTotal = subtotal + tax;            // 請求金額（税込）

      // -------------------------------------------------------------
      // 1. 御請求書（頭紙シート）
      // -------------------------------------------------------------
      html.push('<div class="sheet corp-item corp-item-' + cIdx + '" id="sheet-corp-' + cIdx + '-inv">');
      html.push('  <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">');
      html.push('    <img src="' + LOGO_DATA_URI + '" alt="まちのり" style="height: 42px; width: auto; object-fit: contain;">');
      html.push('    <div style="font-size: 13px; color: #555;">登録番号: <strong>T6-2200-0100-5078</strong></div>');
      html.push('  </div>');
      html.push('  <div class="inv-header">');
      html.push('    <div>');
      html.push('      <div class="inv-to">' + escapeHtml(s.corporateClientName) + ' 御中</div>');
      html.push('      <div style="font-size: 13px; margin-top: 15px;">下記の通りご請求申し上げます。</div>');
      html.push('      <div class="inv-total-box">');
      html.push('        請求金額<span class="inv-total-val">￥' + formatMoney(grandTotal) + '-</span> <span style="font-size: 12px; font-weight: normal;">(消費税込)</span>');
      html.push('      </div>');
      html.push('    </div>');
      html.push('    <div class="inv-issuer" style="position: relative; min-width: 250px;">');
      html.push('      <img src="' + SEAL_DATA_URI + '" alt="印" style="position: absolute; right: 4px; top: 34px; width: 86px; height: 68px; pointer-events: none; opacity: 0.82; object-fit: fill; z-index: 1;">');
      html.push('      <div style="position: relative; z-index: 2;">');
      html.push('        <div>発行日：' + escapeHtml(issueDate) + '</div>');
      html.push('        <div style="margin-top: 6px;">〒920-0852</div>');
      html.push('        <div>石川県金沢市此花町 3-2 ライブ1ビル 1F</div>');
      html.push('        <div style="font-size: 14px; font-weight: bold; margin: 4px 0;">シェアサイクル まちのり事務局</div>');
      html.push('        <div>TEL: 076-255-1747　FAX: 076-255-1757</div>');
      html.push('        <div style="font-size: 11px; color: #555;">(株式会社日本海コンサルタント)</div>');
      html.push('      </div>');
      html.push('    </div>');
      html.push('  </div>');

      html.push('  <div class="inv-title">御　請　求　書</div>');

      html.push('  <table class="inv-table">');
      html.push('    <thead>');
      html.push('      <tr>');
      html.push('        <th style="width: 45%;">品　　目</th>');
      html.push('        <th style="width: 15%;">数　量</th>');
      html.push('        <th style="width: 20%;">単　価</th>');
      html.push('        <th style="width: 20%;">金　額</th>');
      html.push('      </tr>');
      html.push('    </thead>');
      html.push('    <tbody>');
      html.push('      <tr>');
      html.push('        <td>' + escapeHtml(itemTitle) + '<br><span style="font-size: 11px; color: #555;">' + escapeHtml(periodFullText) + '</span></td>');
      html.push('        <td class="center">-</td>');
      html.push('        <td class="num">-</td>');
      html.push('        <td class="num">-</td>');
      html.push('      </tr>');
      html.push('      <tr>');
      html.push('        <td>■基本料金</td>');
      html.push('        <td class="center">' + users + '</td>');
      html.push('        <td class="num">' + formatMoney(basicUnit) + '</td>');
      html.push('        <td class="num">' + formatMoney(basicTotal) + '</td>');
      html.push('      </tr>');
      html.push('      <tr>');
      html.push('        <td>■追加料金（利用料金合計）</td>');
      html.push('        <td class="center">1</td>');
      html.push('        <td class="num">' + formatMoney(usage) + '</td>');
      html.push('        <td class="num">' + formatMoney(usage) + '</td>');
      html.push('      </tr>');
      for (var b = 0; b < 3; b++) {
        html.push('      <tr><td>&nbsp;</td><td></td><td></td><td></td></tr>');
      }
      html.push('      <tr>');
      html.push('        <td colspan="3" style="text-align: right; font-weight: bold;">小計</td>');
      html.push('        <td class="num" style="font-weight: bold;">' + formatMoney(subtotal) + '</td>');
      html.push('      </tr>');
      html.push('      <tr>');
      html.push('        <td colspan="3" style="text-align: right;">消費税 (10%)</td>');
      html.push('        <td class="num">' + formatMoney(tax) + '</td>');
      html.push('      </tr>');
      html.push('      <tr>');
      html.push('        <td colspan="3" style="text-align: right; font-weight: bold; background: #fafafa;">合計</td>');
      html.push('        <td class="num" style="font-weight: bold; font-size: 15px; background: #fafafa;">￥' + formatMoney(grandTotal) + '</td>');
      html.push('      </tr>');
      html.push('    </tbody>');
      html.push('  </table>');

      html.push('  <div class="bank-box" id="bank-box-' + cIdx + '">');
      html.push('    <div class="bank-info-transfer" id="bank-transfer-' + cIdx + '">');
      html.push('      <div class="bank-title">お振込み先</div>');
      html.push('      <div><strong>北國銀行　増泉支店　普通預金：10073</strong></div>');
      html.push('      <div>口座名義：<strong>(株)日本海コンサルタント</strong></div>');
      html.push('      <div style="margin-top: 4px; font-size: 11px; color: #555;">※恐れ入りますが、振込手数料はお客様のご負担でお願い致します。</div>');
      html.push('    </div>');
      html.push('    <div class="bank-info-debit" id="bank-debit-' + cIdx + '" style="display: none;">');
      html.push('      <div class="bank-title">口座振替について</div>');
      html.push('      <div style="font-size: 13px; font-weight: bold; line-height: 1.8; color: #111;">※口座振替日　毎月24日（24日が休みの場合、翌平日振替となります。）</div>');
      html.push('    </div>');
      html.push('  </div>');
      html.push('</div>'); // sheet

      // -------------------------------------------------------------
      // 2. 利用明細書シート（長大な場合はA4ごとに複数ページ分割）
      // -------------------------------------------------------------
      var detailRows = [];
      var rowNum = 1;

      // 基本料金行
      for (var u = 0; u < users; u++) {
        detailRows.push({
          no: rowNum++,
          userId: '-',
          kind: '基本料',
          price: basicUnit,
          rPort: '-',
          rDate: '-',
          retPort: '-',
          retDate: '-'
        });
      }

      // 乗車明細行
      for (var h = 0; h < hList.length; h++) {
        var rec = hList[h];
        var usageObj = rec.usage || {};
        if (rec.invoiceItemName === '月額基本料' || (!usageObj.rentalPortName && !usageObj.rentalStartTs)) {
          continue;
        }
        detailRows.push({
          no: rowNum++,
          userId: cleanUserId(usageObj.userUniqueCode),
          kind: (rec.invoiceItemName === '利用料金' || rec.invoiceItemName === '利用') ? '利用' : (rec.invoiceItemName || '利用'),
          price: getDetailPrice(rec),
          rPort: usageObj.rentalPortName || '-',
          rDate: formatYmdHm(usageObj.rentalStartTs || usageObj.rentalDateTime),
          retPort: usageObj.returnPortName || '-',
          retDate: formatYmdHm(usageObj.returnTs || usageObj.returnDateTime)
        });
      }

      // 1ページあたり最大28行でページ送り
      var ROWS_PER_PAGE = 28;
      var totalPages = Math.max(1, Math.ceil(detailRows.length / ROWS_PER_PAGE));

      for (var pIdx = 0; pIdx < totalPages; pIdx++) {
        var pageStart = pIdx * ROWS_PER_PAGE;
        var pageRows = detailRows.slice(pageStart, pageStart + ROWS_PER_PAGE);
        var pageSuffix = totalPages > 1 ? ' (' + (pIdx + 1) + '/' + totalPages + ')' : '';

        html.push('<div class="sheet corp-item corp-item-' + cIdx + '" id="sheet-corp-' + cIdx + '-det-' + pIdx + '">');
        html.push('  <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">');
        html.push('    <img src="' + LOGO_DATA_URI + '" alt="まちのり" style="height: 36px; width: auto; object-fit: contain;">');
        html.push('    <div style="font-size: 12px; color: #666;">シェアサイクル まちのり' + escapeHtml(pageSuffix) + '</div>');
        html.push('  </div>');
        html.push('  <div class="detail-title">利　用　明　細　書</div>');
        html.push('  <div class="detail-meta">');
        html.push('    <div><strong style="font-size: 16px;">' + escapeHtml(s.corporateClientName) + ' 御中</strong></div>');
        html.push('    <div>発行日：' + escapeHtml(issueDate) + '</div>');
        html.push('  </div>');
        html.push('  <div style="font-size: 13px; margin-bottom: 10px;">利用期間：' + escapeHtml(periodText) + '</div>');

        html.push('  <table class="detail-table">');
        html.push('    <thead>');
        html.push('      <tr>');
        html.push('        <th style="width: 3.5%;">NO.</th>');
        html.push('        <th style="width: 18%;">ユーザーID</th>');
        html.push('        <th style="width: 5.5%;">種別</th>');
        html.push('        <th style="width: 7%;">料金(税抜)</th>');
        html.push('        <th style="width: 19%;">利用開始ポート</th>');
        html.push('        <th style="width: 12.5%;">利用開始日時</th>');
        html.push('        <th style="width: 19%;">返却終了ポート</th>');
        html.push('        <th style="width: 12.5%;">返却終了日時</th>');
        html.push('      </tr>');
        html.push('    </thead>');
        html.push('    <tbody>');

        for (var r = 0; r < pageRows.length; r++) {
          var rowItem = pageRows[r];

          html.push('      <tr>');
          html.push('        <td style="text-align: center;">' + rowItem.no + '</td>');
          html.push('        <td style="padding: 3px 2px;" title="' + escapeHtml(rowItem.userId) + '">' + renderUserIdCell(rowItem.userId) + '</td>');
          html.push('        <td style="text-align: center; font-size: 10px;">' + escapeHtml(rowItem.kind) + '</td>');
          html.push('        <td style="text-align: right;">' + formatMoney(rowItem.price) + '</td>');
          html.push('        <td title="' + escapeHtml(rowItem.rPort) + '">' + renderPortCell(rowItem.rPort) + '</td>');
          html.push('        <td style="font-size: 8.0px; letter-spacing: -0.3px; text-align: center; padding: 4px 1px;">' + escapeHtml(rowItem.rDate) + '</td>');
          html.push('        <td title="' + escapeHtml(rowItem.retPort) + '">' + renderPortCell(rowItem.retPort) + '</td>');
          html.push('        <td style="font-size: 8.0px; letter-spacing: -0.3px; text-align: center; padding: 4px 1px;">' + escapeHtml(rowItem.retDate) + '</td>');
          html.push('      </tr>');
        }

        html.push('    </tbody>');
        html.push('  </table>');
        html.push('  <div class="note">※ 上記金額は、税抜きです。</div>');
        html.push('</div>'); // sheet
      }
    }

    html.push('</div>'); // sheet-container

    html.push('</body>');
    html.push('</html>');

    return html.join('\n');
  }

  function bindPreviewWindowEvents(previewWin) {
    if (!previewWin || !previewWin.document) return;
    var doc = previewWin.document;

    var dropdownBtn = doc.getElementById('btnToggleDropdown');
    var panel = doc.getElementById('corpDropdownPanel');
    var printBtn = doc.getElementById('btnPrint');
    var countLabel = doc.getElementById('selectedCountLabel');
    var selectAllBtn = doc.getElementById('btnSelectAll');
    var deselectAllBtn = doc.getElementById('btnDeselectAll');
    var checkboxes = Array.from(doc.querySelectorAll('.corp-checkbox'));

    var excluded = [];
    try {
      var saved = localStorage.getItem(STORAGE_KEY_EXCLUDED);
      if (saved) excluded = JSON.parse(saved) || [];
    } catch (e) {}

    // 初期状態: 除外リストにあるもののみチェックOFF
    checkboxes.forEach(function (cb) {
      var cid = cb.getAttribute('data-corpid');
      if (excluded.indexOf(cid) !== -1) {
        cb.checked = false;
      }
    });

    function updateVisibility() {
      var selectedCount = 0;
      var newExcluded = [];
      checkboxes.forEach(function (cb) {
        var cIdx = cb.getAttribute('data-corpindex');
        var cId = cb.getAttribute('data-corpid');
        var isChecked = cb.checked;
        var sheets = doc.querySelectorAll('.sheet.corp-item-' + cIdx);
        sheets.forEach(function (sh) {
          sh.style.display = isChecked ? '' : 'none';
        });
        if (isChecked) {
          selectedCount++;
        } else {
          newExcluded.push(cId);
        }
      });
      if (countLabel) countLabel.textContent = selectedCount;
      try {
        localStorage.setItem(STORAGE_KEY_EXCLUDED, JSON.stringify(newExcluded));
      } catch (e) {}
    }

    updateVisibility();

    if (dropdownBtn && panel) {
      dropdownBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        panel.classList.toggle('show');
      });
      panel.addEventListener('click', function (e) {
        e.stopPropagation();
      });
      doc.addEventListener('click', function () {
        panel.classList.remove('show');
      });
    }

    checkboxes.forEach(function (cb) {
      cb.addEventListener('change', updateVisibility);
    });

    if (selectAllBtn) {
      selectAllBtn.addEventListener('click', function () {
        checkboxes.forEach(function (cb) { cb.checked = true; });
        updateVisibility();
      });
    }
    if (deselectAllBtn) {
      deselectAllBtn.addEventListener('click', function () {
        checkboxes.forEach(function (cb) { cb.checked = false; });
        updateVisibility();
      });
    }

    // 口座振替トグル・キャッシュ制御
    var debitDropdownBtn = doc.getElementById('btnToggleDebitDropdown');
    var debitPanel = doc.getElementById('debitDropdownPanel');
    var debitCountLabel = doc.getElementById('debitCountLabel');
    var selectAllDebitBtn = doc.getElementById('btnDebitSelectAll');
    var deselectAllDebitBtn = doc.getElementById('btnDebitDeselectAll');
    var debitCheckboxes = Array.from(doc.querySelectorAll('.debit-checkbox'));

    var directDebitList = [];
    try {
      var savedDebit = localStorage.getItem(STORAGE_KEY_DIRECT_DEBIT);
      if (savedDebit) directDebitList = JSON.parse(savedDebit) || [];
    } catch (e) {}

    // 初期状態: 口座振替リストにあるものをチェックON
    debitCheckboxes.forEach(function (cb) {
      var cid = cb.getAttribute('data-corpid');
      var cname = cb.getAttribute('data-corpname');
      if (directDebitList.indexOf(cid) !== -1 || directDebitList.indexOf(cname) !== -1) {
        cb.checked = true;
      }
    });

    function updateDebitStatus() {
      var debitCount = 0;
      var newDebitList = [];
      debitCheckboxes.forEach(function (cb) {
        var cIdx = cb.getAttribute('data-corpindex');
        var cId = cb.getAttribute('data-corpid');
        var isChecked = cb.checked;
        var transferEl = doc.getElementById('bank-transfer-' + cIdx);
        var debitEl = doc.getElementById('bank-debit-' + cIdx);
        if (transferEl && debitEl) {
          transferEl.style.display = isChecked ? 'none' : 'block';
          debitEl.style.display = isChecked ? 'block' : 'none';
        }
        if (isChecked) {
          debitCount++;
          newDebitList.push(cId);
        }
      });
      if (debitCountLabel) debitCountLabel.textContent = debitCount;
      try {
        localStorage.setItem(STORAGE_KEY_DIRECT_DEBIT, JSON.stringify(newDebitList));
      } catch (e) {}
    }

    updateDebitStatus();

    if (debitDropdownBtn && debitPanel) {
      debitDropdownBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (panel) panel.classList.remove('show');
        debitPanel.classList.toggle('show');
      });
      debitPanel.addEventListener('click', function (e) {
        e.stopPropagation();
      });
      doc.addEventListener('click', function () {
        debitPanel.classList.remove('show');
      });
    }

    if (dropdownBtn && panel && debitPanel) {
      dropdownBtn.addEventListener('click', function () {
        debitPanel.classList.remove('show');
      });
    }

    debitCheckboxes.forEach(function (cb) {
      cb.addEventListener('change', updateDebitStatus);
    });

    if (selectAllDebitBtn) {
      selectAllDebitBtn.addEventListener('click', function () {
        debitCheckboxes.forEach(function (cb) { cb.checked = true; });
        updateDebitStatus();
      });
    }
    if (deselectAllDebitBtn) {
      deselectAllDebitBtn.addEventListener('click', function () {
        debitCheckboxes.forEach(function (cb) { cb.checked = false; });
        updateDebitStatus();
      });
    }

    if (printBtn) {
      printBtn.addEventListener('click', function () {
        previewWin.focus();
        setTimeout(function () {
          previewWin.print();
        }, 50);
      });
    }

    // プレビュー画面（about:blank）に古い同梱版upsellが注入された場合でも
    // 右下に最新ピル型・上向き展開で綺麗に表示するようShadow DOMを整流化
    function alignUpsellInPreview() {
      try {
        var host = doc.querySelector('[data-dbsext-upsell]');
        if (!host || !host.shadowRoot) return;
        if (host.shadowRoot.querySelector('#dbsext-preview-upsell-style')) return;

        var s = doc.createElement('style');
        s.id = 'dbsext-preview-upsell-style';
        s.textContent = [
          ':host { position: fixed !important; top: auto !important; bottom: 12px !important; right: 140px !important; left: auto !important; z-index: 2147483000 !important; }',
          '.panel { position: relative !important; background: transparent !important; box-shadow: none !important; border-radius: 0 !important; width: auto !important; }',
          '.header { padding: 8px 14px !important; display: inline-flex !important; align-items: center !important; gap: 6px !important; background-color: #083f75 !important; color: #ffffff !important; border-radius: 20px !important; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25) !important; font-size: 12px !important; line-height: 1.2 !important; white-space: nowrap !important; }',
          '.header:hover { background-color: #0b5cab !important; }',
          '.body { position: absolute !important; bottom: calc(100% + 8px) !important; right: 0 !important; top: auto !important; width: 260px !important; background-color: #0b5cab !important; border-radius: 8px !important; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3) !important; }',
          '.body.collapsed { display: none !important; }'
        ].join('\n');
        host.shadowRoot.appendChild(s);
      } catch (e) {}
    }

    alignUpsellInPreview();
    if (typeof MutationObserver !== 'undefined' && doc.body) {
      try {
        var upsellObserver = new MutationObserver(function () {
          alignUpsellInPreview();
        });
        upsellObserver.observe(doc.body, { childList: true, subtree: true });
      } catch (e) {}
    }
  }

  function showInvoiceModal() {
    if (typeof document === 'undefined') return;

    var existing = document.querySelector('[' + MODAL_ATTR + ']');
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing); // dbsext:own-ui
    }

    var now = new Date();
    var defYear = now.getFullYear();
    var defMonth = now.getMonth();
    if (defMonth === 0) {
      defMonth = 12;
      defYear--;
    }

    var overlay = document.createElement('div');
    overlay.setAttribute(MODAL_ATTR, '1');
    overlay.style.position = 'fixed';
    overlay.style.top = '0';
    overlay.style.left = '0';
    overlay.style.width = '100vw';
    overlay.style.height = '100vh';
    overlay.style.backgroundColor = 'rgba(0, 0, 0, 0.5)';
    overlay.style.zIndex = '999999';
    overlay.style.display = 'flex';
    overlay.style.alignItems = 'center';
    overlay.style.justifyContent = 'center';

    var modal = document.createElement('div');
    modal.style.backgroundColor = '#ffffff';
    modal.style.borderRadius = '8px';
    modal.style.padding = '24px';
    modal.style.maxWidth = '460px';
    modal.style.width = '90%';
    modal.style.boxShadow = '0 10px 25px rgba(0,0,0,0.2)';
    modal.style.fontFamily = 'sans-serif';
    modal.style.color = '#333';

    var title = document.createElement('h3');
    title.textContent = '金沢法人 請求書・利用明細書発行';
    title.style.margin = '0 0 16px 0';
    title.style.fontSize = '18px';
    title.style.color = (D.CONFIG && D.CONFIG.ACCENT) || '#0b5cab';
    modal.appendChild(title);

    var desc = document.createElement('div');
    desc.textContent = '対象年月を選択し、全社一括または個別・複数選択の印刷プレビュー（PDF出力）を開きます。';
    desc.style.fontSize = '13px';
    desc.style.color = '#666';
    desc.style.marginBottom = '16px';
    modal.appendChild(desc);

    var formGroup = document.createElement('div');
    formGroup.style.marginBottom = '16px';

    var lbl = document.createElement('label');
    lbl.textContent = '対象年月: ';
    lbl.style.fontSize = '14px';
    lbl.style.fontWeight = 'bold';
    lbl.style.marginRight = '8px';

    var selectYear = document.createElement('select');
    selectYear.style.padding = '6px';
    selectYear.style.marginRight = '6px';
    for (var y = now.getFullYear(); y >= now.getFullYear() - 2; y--) {
      var optY = document.createElement('option');
      optY.value = String(y);
      optY.textContent = y + '年';
      if (y === defYear) optY.selected = true;
      selectYear.appendChild(optY);
    }

    var selectMonth = document.createElement('select');
    selectMonth.style.padding = '6px';
    for (var m = 1; m <= 12; m++) {
      var optM = document.createElement('option');
      optM.value = String(m);
      optM.textContent = m + '月分';
      if (m === defMonth) optM.selected = true;
      selectMonth.appendChild(optM);
    }

    formGroup.appendChild(lbl);
    formGroup.appendChild(selectYear);
    formGroup.appendChild(selectMonth);
    modal.appendChild(formGroup);

    var progressWrap = document.createElement('div');
    progressWrap.style.cssText = 'display: none; margin-bottom: 12px; background: #e9ecef; border-radius: 6px; height: 12px; overflow: hidden; position: relative; border: 1px solid #ced4da;';
    var progressBar = document.createElement('div');
    progressBar.style.cssText = 'width: 0%; height: 100%; background: linear-gradient(90deg, #0b5cab, #28a745); transition: width 0.25s ease; border-radius: 4px;';
    progressWrap.appendChild(progressBar);
    modal.appendChild(progressWrap);

    var statusText = document.createElement('div');
    statusText.style.fontSize = '13px';
    statusText.style.color = '#555';
    statusText.style.marginBottom = '16px';
    statusText.style.minHeight = '36px';
    statusText.style.lineHeight = '1.4';
    modal.appendChild(statusText);

    var btnRow = document.createElement('div');
    btnRow.style.display = 'flex';
    btnRow.style.justifyContent = 'flex-end';
    btnRow.style.gap = '10px';

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'キャンセル';
    cancelBtn.style.padding = '8px 16px';
    cancelBtn.style.border = '1px solid #ccc';
    cancelBtn.style.borderRadius = '4px';
    cancelBtn.style.background = '#fff';
    cancelBtn.style.cursor = 'pointer';
    cancelBtn.addEventListener('click', function () {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay); // dbsext:own-ui
    });

    var submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.textContent = 'プレビューを開く';
    submitBtn.style.padding = '8px 20px';
    submitBtn.style.border = 'none';
    submitBtn.style.borderRadius = '4px';
    submitBtn.style.background = (D.CONFIG && D.CONFIG.ACCENT) || '#0b5cab';
    submitBtn.style.color = '#fff';
    submitBtn.style.fontWeight = 'bold';
    submitBtn.style.cursor = 'pointer';

    submitBtn.addEventListener('click', function () {
      var previewWin = null;
      try {
        previewWin = window.open('about:blank', '_blank');
        if (previewWin && previewWin.document) {
          previewWin.document.open();
          previewWin.document.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>データ収集中…</title></head><body style="font-family: \'Meiryo\', sans-serif; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #eef2f5;"><div style="text-align: center; padding: 32px 36px; background: white; border-radius: 10px; box-shadow: 0 4px 16px rgba(0,0,0,0.12); width: 420px; max-width: 90%;"><h3 style="color: #0b5cab; margin-top: 0; margin-bottom: 12px;">シェアサイクル まちのり</h3><p id="tabProgressMsg" style="color: #333; font-size: 14px; margin-bottom: 14px;">金沢エリアの法人精算データを取得中…</p><div style="background: #e9ecef; border-radius: 6px; height: 14px; overflow: hidden; border: 1px solid #ced4da; margin-bottom: 10px;"><div id="tabProgressBar" style="width: 0%; height: 100%; background: linear-gradient(90deg, #0b5cab, #28a745); transition: width 0.25s ease;"></div></div><div id="tabProgressSub" style="font-size: 12px; color: #666; min-height: 18px;"></div></div></body></html>');
          previewWin.document.close();
        }
      } catch (e) {
        log('ウィンドウ先行確保エラー: ' + e, true);
      }

      var yVal = parseInt(selectYear.value, 10);
      var mVal = parseInt(selectMonth.value, 10);
      var yStr = String(yVal);
      var mStr = String(mVal).padStart(2, '0');
      var lastDayVal = new Date(yVal, mVal, 0).getDate();

      var periodFrom = yStr + mStr + '01';
      var periodTo = yStr + mStr + String(lastDayVal).padStart(2, '0');
      var dateFromDash = yStr + '-' + mStr + '-01';
      var dateToDash = yStr + '-' + mStr + '-' + String(lastDayVal).padStart(2, '0');

      var issueDateStr = yStr + '年' + mVal + '月末日';

      submitBtn.disabled = true;
      submitBtn.style.opacity = '0.6';
      progressWrap.style.display = 'block';
      progressBar.style.width = '5%';
      statusText.style.color = '#0b5cab';
      statusText.innerHTML = '<strong>金沢エリアの法人精算データを取得中…</strong>';

      function updateProgress(curCount, totalCount, corpName) {
        var pct = totalCount > 0 ? Math.round((curCount / totalCount) * 100) : 5;
        progressBar.style.width = pct + '%';
        statusText.style.color = '#0b5cab';
        statusText.innerHTML = '<strong>利用明細データを取得中 (' + curCount + ' / ' + totalCount + ' 社) ' + pct + '%</strong><br>' +
          '<span style="font-size: 11.5px; color: #666;">' + escapeHtml(corpName || '') + '</span>';

        if (previewWin && !previewWin.closed && previewWin.document) {
          try {
            var pDoc = previewWin.document;
            var pBar = pDoc.getElementById('tabProgressBar');
            var pMsg = pDoc.getElementById('tabProgressMsg');
            var pSub = pDoc.getElementById('tabProgressSub');
            if (pBar) pBar.style.width = pct + '%';
            if (pMsg) pMsg.innerHTML = '利用明細データを取得中 (<strong>' + curCount + ' / ' + totalCount + ' 社</strong>) ' + pct + '%';
            if (pSub) pSub.textContent = corpName || '';
            pDoc.title = 'データ取得中 (' + curCount + '/' + totalCount + ')…';
          } catch (e) {
            // ignore
          }
        }
      }

      fetchCorporateSettlementRecords(periodFrom, periodTo)
        .then(function (corps) {
          if (!corps || corps.length === 0) {
            throw new Error(yVal + '年' + mVal + '月の金沢エリア法人データが見つかりませんでした');
          }

          updateProgress(0, corps.length, '準備中');

          var results = [];
          var idx = 0;

          function nextCorp() {
            if (idx >= corps.length) {
              return Promise.resolve(results);
            }
            var cur = corps[idx++];
            updateProgress(idx, corps.length, cur.corporateClientName);

            return fetchCorporateHistories(cur.corporateId, dateFromDash, dateToDash)
              .then(function (histories) {
                results.push({ summary: cur, histories: histories });
                return nextCorp();
              });
          }

          return nextCorp();
        })
        .then(function (corpDataList) {
          statusText.style.color = '#28a745';
          statusText.textContent = '完了！プレビューを表示しています…';

          var fullHtml = buildPrintViewHtml({
            year: yVal,
            month: mVal,
            issueDate: issueDateStr,
            corporations: corpDataList
          });

          if (previewWin && !previewWin.closed) {
            previewWin.document.open();
            previewWin.document.write(fullHtml);
            previewWin.document.close();
            bindPreviewWindowEvents(previewWin);
            setTimeout(function () {
              if (overlay.parentNode) overlay.parentNode.removeChild(overlay); // dbsext:own-ui
            }, 1000);
          } else {
            statusText.style.color = '#e6a23c';
            statusText.innerHTML = '<strong>データ準備完了！</strong><br>' +
              'ブラウザにより新規タブが制限されたため、下のボタンを押してプレビューを開いてください。<br>' +
              '<small style="color: #666;">（アドレスバー右端の「ポップアップがブロックされました」アイコンから「常に許可」を設定すると次回以降自動で開きます）</small>';

            submitBtn.disabled = false;
            submitBtn.style.opacity = '1';
            submitBtn.textContent = '👉 プレビューを表示する';
            submitBtn.onclick = function () {
              var w = window.open('', '_blank');
              if (w) {
                w.document.open();
                w.document.write(fullHtml);
                w.document.close();
                bindPreviewWindowEvents(w);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay); // dbsext:own-ui
              }
            };
          }
        })
        .catch(function (err) {
          if (previewWin && !previewWin.closed) {
            previewWin.close();
          }
          submitBtn.disabled = false;
          submitBtn.style.opacity = '1';
          statusText.style.color = '#d9534f';
          statusText.textContent = 'エラー: ' + ((err && err.message) ? err.message : String(err));
          log('請求書発行エラー: ' + err, true);
        });
    });

    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(submitBtn);
    modal.appendChild(btnRow);

    overlay.appendChild(modal);
    document.body.appendChild(overlay);
  }

  function findInvoiceButtonTarget() {
    // 法人契約情報（/corporate-clients）および精算画面のコンテンツコンテナ（操作ボタン群またはフォーム）を探す。
    // SPA遷移直後の大枠（main, .main-content, document.body）へのフォールバックは
    // サイドバー上部等の誤った位置への挿入原因となるため行わない（Vueコンポーネント描画待機）。
    return document.querySelector('.operation-buttons, .el-form, .action-area');
  }

  function mountInvoiceButton() {
    if (typeof document === 'undefined' || !document.body) return;

    if (!isKanazawaAreaSelected() || !isEligiblePage()) {
      var oldBtn = document.querySelector('[' + BUTTON_ATTR + ']');
      if (oldBtn && oldBtn.parentNode) {
        oldBtn.parentNode.removeChild(oldBtn); // dbsext:own-ui
      }
      return;
    }

    var targetContainer = findInvoiceButtonTarget();
    var existingBtn = document.querySelector('[' + BUTTON_ATTR + ']');

    if (existingBtn) {
      if (targetContainer) {
        // すでにボタンが存在するが、ターゲットコンテナの外（body直下等）にある場合は正しい位置へ移動（自己修復）
        if (existingBtn.parentNode !== targetContainer) {
          if (targetContainer.firstChild) {
            targetContainer.insertBefore(existingBtn, targetContainer.firstChild);
          } else {
            targetContainer.appendChild(existingBtn);
          }
        }
      } else {
        // コンテンツコンテナがまだ描画されていないのにbody直下などにボタンがある場合は一旦撤去し、再描画を待つ
        if (existingBtn.parentNode === document.body) {
          existingBtn.parentNode.removeChild(existingBtn); // dbsext:own-ui
        }
      }
      return;
    }

    // 適切なターゲットコンテナが描画されるまではマウントを保留（MutationObserverの再試行に委ねる）
    if (!targetContainer) {
      return;
    }

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute(BUTTON_ATTR, '1');
    btn.textContent = '📄 金沢法人 請求書・明細書発行';
    btn.style.margin = '8px 12px 8px 0';
    btn.style.padding = '8px 16px';
    btn.style.backgroundColor = '#0b5cab';
    btn.style.color = '#ffffff';
    btn.style.border = 'none';
    btn.style.borderRadius = '4px';
    btn.style.fontSize = '14px';
    btn.style.fontWeight = 'bold';
    btn.style.cursor = 'pointer';
    btn.style.boxShadow = '0 2px 4px rgba(0,0,0,0.15)';
    btn.style.transition = 'background-color 0.2s';

    btn.addEventListener('mouseenter', function () {
      btn.style.backgroundColor = '#083f75';
    });
    btn.addEventListener('mouseleave', function () {
      btn.style.backgroundColor = '#0b5cab';
    });
    btn.addEventListener('click', function () {
      showInvoiceModal();
    });

    if (targetContainer.firstChild) {
      targetContainer.insertBefore(btn, targetContainer.firstChild);
    } else {
      targetContainer.appendChild(btn);
    }
  }

  D.invoiceAssets = {
    logoDataUri: LOGO_DATA_URI,
    sealDataUri: SEAL_DATA_URI
  };

  D.corporateInvoices = {
    apply: function () {
      mountInvoiceButton();
    },
    _isKanazawaAreaSelected: isKanazawaAreaSelected,
    _findInvoiceButtonTarget: findInvoiceButtonTarget,
    _mountInvoiceButton: mountInvoiceButton,
    _buildPrintViewHtml: buildPrintViewHtml,
    _formatMoney: formatMoney,
    _STORAGE_KEY_DIRECT_DEBIT: STORAGE_KEY_DIRECT_DEBIT,
    _STORAGE_KEY_EXCLUDED: STORAGE_KEY_EXCLUDED,
    _bindPreviewWindowEvents: bindPreviewWindowEvents,
    _KANAZAWA_AREA_ID: KANAZAWA_AREA_ID
  };

})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 金沢エリア 1日パス提携窓口 利用明細書・料金一覧 一括発行モジュール
 *
 * 目的:
 *   金沢エリア単独選択時のみ、窓口販売パスユーザ（1日パス提携窓口）の利用履歴を取得し、
 *   提携窓口別の「料金一覧」および「まちのり ご利用明細書」を一括印刷・PDF保存可能にする。
 *
 * 契約遵守:
 *   - 金沢エリア単独選択時のみ /charges-settlements にボタン表示（fail-closed）。
 *   - POSTは '/api/invoices/personal/charge-settlement/usage-history/job' のみ（WRITE_EXCEPTIONS）。
 *   - ポーリングは setTimeout 再帰のみ（setInterval 禁止）。
 *   - 外部送信なし、ポータルDOM id セレクタ未使用、自前DOM削除に // dbsext:own-ui 付与。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT = global.DBSEXT || {};

  var KANAZAWA_AREA_ID = 'AREA:01KY4M9DXHZ0KR4AY8KF4G16WX-t';
  var USAGE_HISTORY_ENDPOINT = '/api/invoices/personal/charge-settlement/usage-history/job';
  var TARGET_USER_KIND = '窓口販売パスユーザ';
  var USER_CODE_RE = /^USER:[A-Za-z0-9:_-]{1,256}$/;
  var YYYYMMDD_RE = /^\d{8}$/;

  var BUTTON_ATTR = 'data-one-day-pass-invoices-btn';
  var MODAL_ATTR = 'data-one-day-pass-invoices-modal';
  var STYLE_ATTR = 'data-one-day-pass-invoices-style';

  var POLL_MAX_ATTEMPTS = 60;
  var POLL_INTERVAL_MS = 2000;
  var JOB_CONCURRENCY = 1;
  var CARD_PASS_CONCURRENCY = 8;

  var DEFAULT_UNIT_PRICE = 1650;
  var CRUISE_SPECIAL_PRICE = 1000;
  var TOURIST_UNIT_PRICE = 1430;
  var CACHE_KEY_PREFIX = 'dbsext:odp:cache:v1:';
  var PREFS_KEY = 'dbsext:odp:prefs:v1';
  var ENABLE_INVOICE_PRINT_UI = false;

  var COUNTER_MASTER = [
    { code: '001', prefix: 'machinori_', name: 'まちのり事務局', unitPrice: 1650, feeRate: 0, payType: 'cash', isMachinori: true },
    { code: '002', prefix: 'nikko_', name: 'ホテル日航金沢', unitPrice: 1650, feeRate: 0.1, payType: 'cash' },
    { code: '003', prefix: 'resol_', name: 'ホテルリソルトリニティ金沢', unitPrice: 1650, feeRate: 0.1, payType: 'transfer' },
    { code: '004', prefix: 'manten_', name: '金沢マンテンホテル駅前', unitPrice: 1650, feeRate: 0.1, payType: 'cash' },
    { code: '006', prefix: 'kenroku_', name: '兼六園観光案内所', unitPrice: 1650, feeRate: 0.1, payType: 'cash' },
    { code: '007', prefix: 'shiinoki_', name: 'しいのき迎賓館', unitPrice: 1650, feeRate: 0.1, payType: 'cash' },
    { code: '009', prefix: 'cruise_', name: '金沢港クルーズターミナル', unitPrice: 1650, feeRate: 0.1, payType: 'cash', allowPriceToggle: true },
    { code: '010', prefix: 'sainoniwa_', name: '金沢彩の庭ホテル', unitPrice: 1650, feeRate: 0.1, payType: 'cash' },
    { code: '011', prefix: 'amanek_', name: 'ホテルアマネク金沢', unitPrice: 1650, feeRate: 0.1, payType: 'transfer' },
    { code: '012', prefix: null, name: '株式会社 新日本ツーリスト', unitPrice: 1430, feeRate: 0, payType: 'transfer', isTouristDest: true },
    { code: '013', prefix: 'tokyu_', name: '金沢東急ホテル', unitPrice: 1650, feeRate: 0.1, payType: 'cash' },
    { code: '014', prefix: 'densankan_', name: '石川県立伝統産業工芸館', unitPrice: 1650, feeRate: 0.1, payType: 'transfer' },
    { code: '999', prefix: null, name: 'その他（未分類）', unitPrice: 1650, feeRate: 0.1, payType: 'cash', isOther: true }
  ];

  var COUNTER_BY_CODE = {};
  for (var cmIdx = 0; cmIdx < COUNTER_MASTER.length; cmIdx++) {
    COUNTER_BY_CODE[COUNTER_MASTER[cmIdx].code] = COUNTER_MASTER[cmIdx];
  }

  var activeSessionGen = 0;
  var activeSession = null;

  function getStorage() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch (e) {}
    return null;
  }

  function getCacheKey(year, month) {
    return CACHE_KEY_PREFIX + String(year) + '-' + pad2(Number(month));
  }

  function isMonthClosed(year, month, refDate) {
    var now = refDate instanceof Date ? refDate : new Date();
    var curY = now.getFullYear();
    var curM = now.getMonth() + 1;
    var y = Number(year);
    var m = Number(month);
    return y < curY || (y === curY && m < curM);
  }

  function formatCacheTimestamp(isoStr) {
    if (!isoStr) return '';
    var d = new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    return pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) + ' ' +
      pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function serializeCacheItems(items) {
    var out = [];
    if (!Array.isArray(items)) return out;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || typeof it.userUniqueCode !== 'string') continue;
      out.push({
        userUniqueCode: it.userUniqueCode,
        purchaseDate: it.purchaseDate || '-',
        surname: it.surname || it.userUniqueCode,
        serialNumber: it.serialNumber != null ? it.serialNumber : null,
        counterCode: it.counterCode || '999',
        unitPrice: Number(it.unitPrice) || DEFAULT_UNIT_PRICE,
        lookupFailed: !!it.lookupFailed
      });
    }
    return out;
  }

  function deserializeCacheItems(rawItems) {
    var out = [];
    if (!Array.isArray(rawItems)) return out;
    for (var i = 0; i < rawItems.length; i++) {
      var r = rawItems[i];
      if (!r || typeof r.userUniqueCode !== 'string' || !USER_CODE_RE.test(r.userUniqueCode)) continue;
      var lookupFailed = !!r.lookupFailed;
      var rawSurname = lookupFailed ? '' : (typeof r.surname === 'string' ? r.surname : '');
      var normalized = normalizeSurname(rawSurname);
      var counter = classifyCounter(rawSurname);
      var serial = r.serialNumber != null ? r.serialNumber : extractSerialNumber(rawSurname);
      var counterCode = (typeof r.counterCode === 'string' && COUNTER_BY_CODE[r.counterCode])
        ? r.counterCode
        : counter.code;
      var unitPrice = typeof r.unitPrice === 'number' && !isNaN(r.unitPrice)
        ? r.unitPrice
        : counter.unitPrice;
      var note = (counterCode === '009' && unitPrice === CRUISE_SPECIAL_PRICE) ? 'クルーズ特別料金' : '';

      out.push({
        userUniqueCode: r.userUniqueCode,
        firstRentalTs: '',
        firstRentalKey: '',
        purchaseDate: typeof r.purchaseDate === 'string' ? r.purchaseDate : '-',
        rideCount: 1,
        lookupFailed: lookupFailed,
        surname: rawSurname || r.userUniqueCode,
        normalizedSurname: normalized,
        serialNumber: serial,
        originalCounterCode: counter.code,
        counterCode: counterCode,
        unitPrice: unitPrice,
        note: note
      });
    }
    return out;
  }

  function loadMonthCache(year, month) {
    var storage = getStorage();
    if (!storage) return null;
    try {
      var raw = storage.getItem(getCacheKey(year, month));
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items) || typeof parsed.fetchedAt !== 'string') {
        return null;
      }
      return {
        fetchedAt: parsed.fetchedAt,
        isClosedMonth: !!parsed.isClosedMonth,
        items: deserializeCacheItems(parsed.items),
        selectedCodes: Array.isArray(parsed.selectedCodes) ? parsed.selectedCodes.slice() : null
      };
    } catch (e) {
      return null;
    }
  }

  function saveMonthCache(year, month, payload) {
    var storage = getStorage();
    if (!storage || !payload) return false;
    try {
      var data = {
        fetchedAt: payload.fetchedAt || new Date().toISOString(),
        isClosedMonth: !!payload.isClosedMonth,
        items: serializeCacheItems(payload.items),
        selectedCodes: Array.isArray(payload.selectedCodes) ? payload.selectedCodes.slice() : []
      };
      storage.setItem(getCacheKey(year, month), JSON.stringify(data));
      return true;
    } catch (e) {
      return false;
    }
  }

  function loadPrefs() {
    var defaults = { collectionDate: '', hideZeroCounters: true };
    var storage = getStorage();
    if (!storage) return defaults;
    try {
      var raw = storage.getItem(PREFS_KEY);
      if (!raw) return defaults;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return defaults;
      return {
        collectionDate: typeof parsed.collectionDate === 'string' ? parsed.collectionDate : '',
        hideZeroCounters: typeof parsed.hideZeroCounters === 'boolean' ? parsed.hideZeroCounters : true
      };
    } catch (e) {
      return defaults;
    }
  }

  function savePrefs(prefs) {
    var storage = getStorage();
    if (!storage || !prefs) return false;
    try {
      storage.setItem(PREFS_KEY, JSON.stringify({
        collectionDate: typeof prefs.collectionDate === 'string' ? prefs.collectionDate : '',
        hideZeroCounters: !!prefs.hideZeroCounters
      }));
      return true;
    } catch (e) {
      return false;
    }
  }

  function log(msg, isError) {
    if (D.core && typeof D.core.log === 'function') {
      D.core.log('[one-day-pass-invoices] ' + msg, !!isError);
      return;
    }
    if (typeof console === 'undefined') return;
    var fn = isError ? console.error : console.log;
    fn('[DBSEXT:one-day-pass-invoices] ' + msg);
  }

  function runSafeDom(label, fn) {
    if (D.core && typeof D.core.runSuppressed === 'function') {
      D.core.runSuppressed(label, fn);
      return;
    }
    fn();
  }

  function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatMoney(num) {
    var n = Number(num) || 0;
    return n.toLocaleString('ja-JP');
  }

  function pad2(num) {
    var s = String(num);
    return s.length < 2 ? '0' + s : s;
  }

  function formatWarekiDate(date) {
    var d = date instanceof Date ? date : new Date();
    var y = d.getFullYear();
    var m = d.getMonth() + 1;
    var day = d.getDate();
    if (y > 2019 || (y === 2019 && m >= 5)) {
      var reiwaYear = y - 2018;
      return '令和' + (reiwaYear === 1 ? '元' : String(reiwaYear)) + '年' + m + '月' + day + '日';
    }
    return y + '年' + m + '月' + day + '日';
  }

  /**
   * タイムスタンプを 'YYYY/M/D'（ゼロ埋めなし）に整形する
   */
  function formatPurchaseDate(ts) {
    if (!ts) return '-';
    var s = String(ts).trim();
    var m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s);
    if (m) {
      return Number(m[1]) + '/' + Number(m[2]) + '/' + Number(m[3]);
    }
    return s;
  }

  /**
   * 時刻比較用の正規化キーを生成する（YYYY-MM-DD HH:MM:SS 形式、無効時は最大値扱い）
   */
  function normalizeTimestampKey(ts) {
    if (!ts) return '';
    var s = String(ts).trim().replace('T', ' ').replace(/\//g, '-');
    var m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(s);
    if (!m) return s;
    return m[1] + '-' + pad2(Number(m[2])) + '-' + pad2(Number(m[3])) + ' ' +
      pad2(Number(m[4] || 0)) + ':' + pad2(Number(m[5] || 0)) + ':' + pad2(Number(m[6] || 0));
  }

  /**
   * 全角アンダースコア '＿' を半角 '_' に正規化する
   */
  function normalizeSurname(surname) {
    if (surname == null) return '';
    return String(surname).trim().replace(/\uFF3F/g, '_');
  }

  /**
   * surname のプレフィックス（大文字小文字無視・全角＿正規化後）で提携窓口マスタへ分類する
   */
  function classifyCounter(surname) {
    var normalized = normalizeSurname(surname);
    var lower = normalized.toLowerCase();
    for (var i = 0; i < COUNTER_MASTER.length; i++) {
      var entry = COUNTER_MASTER[i];
      if (entry.prefix && lower.indexOf(entry.prefix) === 0) {
        return entry;
      }
    }
    return COUNTER_BY_CODE['999'];
  }

  /**
   * surname 末尾の連番を整数として抽出する（例: Machinori_12385 -> 12385）
   */
  function extractSerialNumber(surname) {
    var normalized = normalizeSurname(surname).replace(/[０-９]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
    });
    var m = /_(\d+)$/.exec(normalized);
    if (!m) return null;
    var num = parseInt(m[1], 10);
    return isNaN(num) ? null : num;
  }

  /**
   * 連番範囲指定文字列をパースする（例: '12266-12346, 12350' -> [{from:12266, to:12346}, {from:12350, to:12350}]）
   */
  function parseSerialSpec(spec) {
    if (!spec || typeof spec !== 'string') {
      return { ranges: [], invalidTokens: [] };
    }
    var ascii = spec
      .replace(/[０-９]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0); })
      .replace(/[－ー―〜～]/g, '-')
      .replace(/[、，]/g, ',');

    var tokens = ascii.split(',');
    var ranges = [];
    var invalidTokens = [];

    for (var i = 0; i < tokens.length; i++) {
      var raw = tokens[i].trim();
      if (!raw) continue;
      var rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(raw);
      if (rangeMatch) {
        var a = parseInt(rangeMatch[1], 10);
        var b = parseInt(rangeMatch[2], 10);
        ranges.push({ from: Math.min(a, b), to: Math.max(a, b) });
        continue;
      }
      var singleMatch = /^(\d+)$/.exec(raw);
      if (singleMatch) {
        var n = parseInt(singleMatch[1], 10);
        ranges.push({ from: n, to: n });
        continue;
      }
      invalidTokens.push(raw);
    }

    return { ranges: ranges, invalidTokens: invalidTokens };
  }

  function serialMatchesRanges(serial, ranges) {
    if (serial == null || !Array.isArray(ranges) || ranges.length === 0) return false;
    for (var i = 0; i < ranges.length; i++) {
      if (serial >= ranges[i].from && serial <= ranges[i].to) return true;
    }
    return false;
  }

  /**
   * 対象年月を3分割（1〜10日 / 11〜20日 / 21〜末日）にする
   */
  function splitMonthIntoPeriods(year, month) {
    var y = parseInt(year, 10);
    var m = parseInt(month, 10);
    var lastDay = new Date(y, m, 0).getDate();
    var ym = String(y) + pad2(m);
    var periods = [];
    var step = 3;
    for (var start = 1; start <= lastDay; start += step) {
      var end = Math.min(start + step - 1, lastDay);
      periods.push({
        label: m + '/' + start + '〜' + m + '/' + end,
        from: ym + pad2(start),
        to: ym + pad2(end)
      });
    }
    return periods;
  }

  /**
   * 内消費税額（10%標準対象）= Math.floor(amount * 10 / 110)
   */
  function calcIncludedTax(amount) {
    var n = Number(amount) || 0;
    if (n <= 0) return 0;
    return Math.floor((n * 10) / 110);
  }

  /**
   * 窓口販売パスユーザのレコード群を userUniqueCode 単位で集約し、
   * 最も早い rentalTs を購入日（利用日）として採用する
   */
  function aggregateCardPassRecords(records, targetYear, targetMonth) {
    var map = {};
    var order = [];
    var targetPrefix = (targetYear && targetMonth)
      ? (String(parseInt(targetYear, 10)) + '/' + String(parseInt(targetMonth, 10)) + '/')
      : '';

    if (!Array.isArray(records)) return [];

    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      if (!rec || rec.userKind !== TARGET_USER_KIND) continue;
      var code = typeof rec.userUniqueCode === 'string' ? rec.userUniqueCode.trim() : '';
      if (!USER_CODE_RE.test(code)) continue;

      var rentalRaw = (typeof rec.rentalTs === 'string' || typeof rec.rentalTs === 'number')
        ? String(rec.rentalTs).trim() : '';
      var paymentRaw = (typeof rec.paymentTs === 'string' || typeof rec.paymentTs === 'number')
        ? String(rec.paymentTs).trim() : '';
      var rentalKey = normalizeTimestampKey(rentalRaw);
      var paymentKey = normalizeTimestampKey(paymentRaw);

      if (!map[code]) {
        var initTs = rentalKey ? rentalRaw : paymentRaw;
        var initKey = rentalKey || paymentKey;
        map[code] = {
          userUniqueCode: code,
          hasRentalTs: !!rentalKey,
          firstRentalTs: initTs,
          firstRentalKey: initKey,
          purchaseDate: formatPurchaseDate(initTs),
          rideCount: 1
        };
        order.push(code);
      } else {
        var entry = map[code];
        entry.rideCount += 1;
        if (rentalKey) {
          if (!entry.hasRentalTs || rentalKey < entry.firstRentalKey) {
            entry.hasRentalTs = true;
            entry.firstRentalTs = rentalRaw;
            entry.firstRentalKey = rentalKey;
            entry.purchaseDate = formatPurchaseDate(rentalRaw);
          }
        } else if (!entry.hasRentalTs && paymentKey && (!entry.firstRentalKey || paymentKey < entry.firstRentalKey)) {
          entry.firstRentalTs = paymentRaw;
          entry.firstRentalKey = paymentKey;
          entry.purchaseDate = formatPurchaseDate(paymentRaw);
        }
      }
    }

    var result = [];
    for (var j = 0; j < order.length; j++) {
      var itemEntry = map[order[j]];
      if (targetPrefix && itemEntry.purchaseDate && itemEntry.purchaseDate.indexOf(targetPrefix) !== 0) {
        continue;
      }
      result.push({
        userUniqueCode: itemEntry.userUniqueCode,
        firstRentalTs: itemEntry.firstRentalTs,
        firstRentalKey: itemEntry.firstRentalKey,
        purchaseDate: itemEntry.purchaseDate,
        rideCount: itemEntry.rideCount
      });
    }
    return result;
  }

  /**
   * 集約レコード＋surname結果から作業用パスアイテム一覧を構築する
   */
  function buildPassItems(aggregatedList, surnameMap, failedMap) {
    var items = [];
    var sMap = surnameMap || {};
    var fMap = failedMap || {};

    for (var i = 0; i < aggregatedList.length; i++) {
      var agg = aggregatedList[i];
      var lookupFailed = !!fMap[agg.userUniqueCode];
      var rawSurname = lookupFailed ? '' : (sMap[agg.userUniqueCode] || '');
      var normalized = normalizeSurname(rawSurname);
      var counter = classifyCounter(rawSurname);
      var serial = extractSerialNumber(rawSurname);

      items.push({
        userUniqueCode: agg.userUniqueCode,
        firstRentalTs: agg.firstRentalTs,
        firstRentalKey: agg.firstRentalKey || normalizeTimestampKey(agg.firstRentalTs),
        purchaseDate: agg.purchaseDate || formatPurchaseDate(agg.firstRentalTs),
        rideCount: agg.rideCount || 1,
        lookupFailed: lookupFailed,
        surname: rawSurname || agg.userUniqueCode,
        normalizedSurname: normalized,
        serialNumber: serial,
        originalCounterCode: counter.code,
        counterCode: counter.code,
        unitPrice: counter.unitPrice,
        note: ''
      });
    }

    items.sort(function (a, b) {
      if (a.firstRentalKey !== b.firstRentalKey) {
        return a.firstRentalKey < b.firstRentalKey ? -1 : 1;
      }
      if (a.serialNumber != null && b.serialNumber != null && a.serialNumber !== b.serialNumber) {
        return a.serialNumber - b.serialNumber;
      }
      return String(a.normalizedSurname || a.userUniqueCode).localeCompare(String(b.normalizedSurname || b.userUniqueCode));
    });

    return items;
  }

  /**
   * Machinori_ アイテムを新日本ツーリスト（012・1,430円・振込）へ振分する
   */
  function assignItemsToTourist(items, targetCodesSet) {
    var changed = 0;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.originalCounterCode !== '001') continue;
      if (!targetCodesSet[item.userUniqueCode]) continue;
      if (item.counterCode !== '012' || item.unitPrice !== TOURIST_UNIT_PRICE) {
        item.counterCode = '012';
        item.unitPrice = TOURIST_UNIT_PRICE;
        changed++;
      }
    }
    return changed;
  }

  /**
   * 新日本ツーリストへ振分されたアイテムをまちのり事務局（001・1,650円・現金）へ戻す
   */
  function revertItemsToOffice(items, targetCodesSet) {
    var changed = 0;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.originalCounterCode !== '001') continue;
      if (!targetCodesSet[item.userUniqueCode]) continue;
      if (item.counterCode !== '001' || item.unitPrice !== DEFAULT_UNIT_PRICE) {
        item.counterCode = '001';
        item.unitPrice = DEFAULT_UNIT_PRICE;
        changed++;
      }
    }
    return changed;
  }

  /**
   * クルーズターミナル明細行の単価を 1,650円 ⇔ 1,000円 でトグルする
   */
  function toggleCruiseItemPrice(items, userUniqueCode) {
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.userUniqueCode === userUniqueCode && item.counterCode === '009') {
        if (item.unitPrice === CRUISE_SPECIAL_PRICE) {
          item.unitPrice = DEFAULT_UNIT_PRICE;
          if (item.note === 'クルーズ特別料金') item.note = '';
        } else {
          item.unitPrice = CRUISE_SPECIAL_PRICE;
          if (!item.note) item.note = 'クルーズ特別料金';
        }
        return item.unitPrice;
      }
    }
    return null;
  }

  /**
   * 窓口別集計および全体サマリ（振込／現金内訳含む）を計算する
   */
  function escapeCsvField(val) {
    var str = val == null ? '' : String(val);
    if (/[",\r\n]/.test(str)) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  function normalizeDateSortKey(purchaseDate) {
    if (typeof purchaseDate !== 'string') return '99999999';
    var m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(purchaseDate.trim());
    if (!m) return '99999999';
    return m[1] + pad2(parseInt(m[2], 10)) + pad2(parseInt(m[3], 10));
  }

  function buildCsvContent(summary, selectedCodes) {
    var lines = ['窓口番号,施設名,利用日,ユーザーID：No,乗車回数'];
    if (!summary || !Array.isArray(summary.groups)) {
      return '\uFEFF' + lines.join('\r\n') + '\r\n';
    }

    var selectedGroups = [];
    for (var i = 0; i < summary.groups.length; i++) {
      var g = summary.groups[i];
      if (!g) continue;
      var isSelected = selectedCodes ? !!selectedCodes[g.code] : !!g.selected;
      if (isSelected) selectedGroups.push(g);
    }

    selectedGroups.sort(function (a, b) {
      var ca = String(a.code || '');
      var cb = String(b.code || '');
      if (ca !== cb) return ca < cb ? -1 : 1;
      return 0;
    });

    for (var gi = 0; gi < selectedGroups.length; gi++) {
      var grp = selectedGroups[gi];
      var grpItems = Array.isArray(grp.items) ? grp.items.slice() : [];
      grpItems.sort(function (a, b) {
        var da = normalizeDateSortKey(a.purchaseDate);
        var db = normalizeDateSortKey(b.purchaseDate);
        if (da !== db) return da < db ? -1 : 1;
        var sa = String(a.surname || a.userUniqueCode || '');
        var sb = String(b.surname || b.userUniqueCode || '');
        if (sa !== sb) return sa < sb ? -1 : 1;
        return 0;
      });

      for (var ii = 0; ii < grpItems.length; ii++) {
        var it = grpItems[ii];
        var row = [
          escapeCsvField(grp.code),
          escapeCsvField(grp.name),
          escapeCsvField(it.purchaseDate || ''),
          escapeCsvField(it.surname || it.userUniqueCode || ''),
          escapeCsvField(it.rideCount != null ? it.rideCount : 1)
        ].join(',');
        lines.push(row);
      }
    }

    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }

  function sanitizeFilenamePart(name) {
    return String(name || '').replace(/[\\/:*?"<>|]/g, '_');
  }

  function downloadCsv(filename, csvContent) {
    if (typeof document === 'undefined' || !document.body || typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return false;
    }
    var blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    runSafeDom('oneDayPassInvoices.downloadCsv', function () {
      document.body.appendChild(a);
      a.click();
      if (a.parentNode) {
        a.parentNode.removeChild(a); // dbsext:own-ui
      }
    });
    if (typeof setTimeout === 'function' && typeof URL.revokeObjectURL === 'function') {
      setTimeout(function () {
        try { URL.revokeObjectURL(url); } catch (e) {}
      }, 1000);
    }
    return true;
  }

  function computeSummary(items, selectedCodeMap) {
    var groupsByCode = {};
    var groups = [];

    for (var i = 0; i < COUNTER_MASTER.length; i++) {
      var m = COUNTER_MASTER[i];
      var g = {
        code: m.code,
        name: m.name,
        unitPrice: m.unitPrice,
        feeRate: m.feeRate,
        payType: m.payType,
        isMachinori: !!m.isMachinori,
        isTouristDest: !!m.isTouristDest,
        allowPriceToggle: !!m.allowPriceToggle,
        isOther: !!m.isOther,
        items: [],
        count: 0,
        depositTotal: 0,
        incentive: 0,
        officeTotal: 0,
        officeTax: 0,
        incentiveTax: 0,
        selected: selectedCodeMap ? !!selectedCodeMap[m.code] : true
      };
      groupsByCode[m.code] = g;
      groups.push(g);
    }

    var failedItems = [];
    for (var j = 0; j < items.length; j++) {
      var item = items[j];
      if (item.lookupFailed) {
        failedItems.push(item);
        continue;
      }
      var grp = groupsByCode[item.counterCode] || groupsByCode['999'];
      grp.items.push(item);
      grp.count += 1;
      grp.depositTotal += Number(item.unitPrice) || 0;
    }

    var totals = {
      selectedCounterCount: 0,
      count: 0,
      depositTotal: 0,
      incentive: 0,
      officeTotal: 0,
      transfer: { count: 0, depositTotal: 0, incentive: 0, officeTotal: 0 },
      cash: { count: 0, depositTotal: 0, incentive: 0, officeTotal: 0 }
    };

    for (var k = 0; k < groups.length; k++) {
      var cur = groups[k];
      cur.incentive = Math.floor(cur.depositTotal * cur.feeRate);
      cur.officeTotal = cur.depositTotal - cur.incentive;
      cur.officeTax = calcIncludedTax(cur.officeTotal);
      cur.incentiveTax = calcIncludedTax(cur.incentive);

      if (cur.selected) {
        totals.selectedCounterCount += 1;
        totals.count += cur.count;
        totals.depositTotal += cur.depositTotal;
        totals.incentive += cur.incentive;
        totals.officeTotal += cur.officeTotal;

        var bucket = cur.payType === 'transfer' ? totals.transfer : totals.cash;
        bucket.count += cur.count;
        bucket.depositTotal += cur.depositTotal;
        bucket.incentive += cur.incentive;
        bucket.officeTotal += cur.officeTotal;
      }
    }

    return {
      groups: groups,
      groupsByCode: groupsByCode,
      totals: totals,
      failedItems: failedItems
    };
  }

  /**
   * 金沢エリアが単独選択されているかを判定する（fail-closed）
   */
  function isKanazawaAreaSelected() {
    if (typeof location === 'undefined') return false;

    var search = location.search || '';
    if (!search && location.href) {
      var qIdx = location.href.indexOf('?');
      if (qIdx !== -1) {
        search = location.href.substring(qIdx);
        var hIdx = search.indexOf('#');
        if (hIdx !== -1) search = search.substring(0, hIdx);
      }
    }

    var query = search.charAt(0) === '?' ? search.substring(1) : search;
    if (query) {
      var pairs = query.split('&');
      var areaIds = [];
      for (var p = 0; p < pairs.length; p++) {
        var part = pairs[p];
        if (!part) continue;
        var eqIdx = part.indexOf('=');
        var rawKey = eqIdx === -1 ? part : part.substring(0, eqIdx);
        var rawVal = eqIdx === -1 ? '' : part.substring(eqIdx + 1);
        var key;
        try {
          key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
        } catch (e) {
          return false;
        }
        if (key === 'selected-area-id') {
          var val;
          try {
            val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
          } catch (e2) {
            return false;
          }
          areaIds.push(val);
        }
      }
      if (areaIds.length > 0) {
        for (var a = 0; a < areaIds.length; a++) {
          if (areaIds[a] !== KANAZAWA_AREA_ID) return false;
        }
        return true;
      }
    }

    if (typeof document !== 'undefined') {
      var headerSelects = document.querySelectorAll('.el-select, select, header, .el-header');
      var disallowed = ['福井', '小松', '敦賀', '上田', '出雲', '松江', '全エリア', 'すべて', '複数'];
      var foundKanazawa = false;
      for (var i = 0; i < headerSelects.length; i++) {
        var txt = (headerSelects[i].textContent || '').trim();
        for (var d = 0; d < disallowed.length; d++) {
          if (txt.indexOf(disallowed[d]) !== -1) {
            return false;
          }
        }
        if (txt.indexOf('金沢') !== -1) {
          foundKanazawa = true;
        }
      }
      return foundKanazawa;
    }

    return false;
  }

  /**
   * 対象画面判定（/charges-settlements のみ）
   */
  function isEligiblePage() {
    if (typeof location === 'undefined') return false;
    var p = location.pathname || '';
    return p === '/charges-settlements' || p === '/charges-settlements/';
  }

  /**
   * 利用履歴ジョブを1期間分投入し、setTimeout 再帰ポーリングで結果を取得する
   */
  function fetchUsageHistoryJob(periodFrom, periodTo, opts) {
    var options = opts || {};
    var maxAttempts = typeof options.maxAttempts === 'number' ? options.maxAttempts : POLL_MAX_ATTEMPTS;
    var pollIntervalMs = typeof options.pollIntervalMs === 'number' ? options.pollIntervalMs : POLL_INTERVAL_MS;
    var isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : function () { return false; };
    var signal = options.signal || null;
    var registerTimer = typeof options.registerTimer === 'function' ? options.registerTimer : null;
    var unregisterTimer = typeof options.unregisterTimer === 'function' ? options.unregisterTimer : null;

    if (!YYYYMMDD_RE.test(String(periodFrom || '')) || !YYYYMMDD_RE.test(String(periodTo || ''))) {
      return Promise.reject(new Error('検索期間フォーマットが不正です'));
    }

    var payload = {
      searchPeriodFrom: String(periodFrom),
      searchPeriodTo: String(periodTo),
      areaId: KANAZAWA_AREA_ID
    };

    return fetch('/api/invoices/personal/charge-settlement/usage-history/job', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: signal || undefined
    })
      .then(function (res) {
        if (!res.ok) throw new Error('利用履歴ジョブ開始に失敗しました: HTTP ' + res.status);
        return res.json();
      })
      .then(function (jobInfo) {
        if (isCancelled()) throw new Error('処理がキャンセルされました');
        var jobId = jobInfo && jobInfo.jobId;
        if (!jobId) throw new Error('利用履歴ジョブIDが取得できませんでした');

        return new Promise(function (resolve, reject) {
          var attempts = 0;

          function scheduleNextPoll() {
            if (isCancelled()) {
              reject(new Error('処理がキャンセルされました'));
              return;
            }
            var timerId = setTimeout(function () {
              if (unregisterTimer) unregisterTimer(timerId);
              poll();
            }, pollIntervalMs);
            if (registerTimer) registerTimer(timerId);
          }

          function poll() {
            if (isCancelled()) {
              reject(new Error('処理がキャンセルされました'));
              return;
            }
            attempts++;
            var getFetchOpts = { credentials: 'include' };
            if (signal) getFetchOpts.signal = signal;

            fetch('/api/invoices/personal/charge-settlement/usage-history/job?jobId=' + encodeURIComponent(jobId), getFetchOpts)
              .then(function (r) {
                if (isCancelled()) return null;
                if ((r.status === 502 || r.status === 503 || r.status === 504 || r.status === 429) && attempts < maxAttempts) {
                  return { status: 'RUNNING' };
                }
                if (!r.ok) throw new Error('ジョブ照会に失敗しました: HTTP ' + r.status);
                return r.json();
              })
              .then(function (result) {
                if (isCancelled()) {
                  reject(new Error('処理がキャンセルされました'));
                  return;
                }
                var status = String((result && result.status) || '').toUpperCase();
                if (status === 'COMPLETED') {
                  if (!result || !Array.isArray(result.dataList)) {
                    reject(new Error('履歴応答形式が不正です'));
                    return;
                  }
                  var dataList = result.dataList;
                  var matched = [];
                  for (var i = 0; i < dataList.length; i++) {
                    var item = dataList[i];
                    if (!item || !Array.isArray(item.records)) {
                      reject(new Error('履歴応答形式が不正です'));
                      return;
                    }
                    var recs = item.records;
                    for (var j = 0; j < recs.length; j++) {
                      var rec = recs[j];
                      if (rec && rec.userKind === TARGET_USER_KIND) {
                        matched.push(rec);
                      }
                    }
                  }
                  resolve(matched);
                } else if (status === 'FAILED') {
                  log('利用履歴ジョブ失敗 (status=FAILED, period=' + periodFrom + '-' + periodTo + ')', true);
                  reject(new Error('利用履歴ジョブが失敗しました'));
                } else if (attempts >= maxAttempts) {
                  reject(new Error('利用履歴ジョブ待機がタイムアウトしました (' + periodFrom + '〜' + periodTo + ')'));
                } else {
                  scheduleNextPoll();
                }
              })
              .catch(reject);
          }

          scheduleNextPoll();
        });
      });
  }

  /**
   * 対象月を3分割（1〜10日 / 11〜20日 / 21〜末日）で並列投入して全窓口販売パス利用履歴を取得する
   */
  function fetchAllUsageHistoriesForMonth(year, month, opts) {
    var options = opts || {};
    var periods = splitMonthIntoPeriods(year, month);
    var completedCount = 0;
    var chunks = new Array(periods.length);
    var cursor = 0;
    var concurrency = Math.min(JOB_CONCURRENCY, Math.max(1, periods.length));
    var isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : function () { return false; };

    function worker() {
      if (isCancelled()) return Promise.reject(new Error('処理がキャンセルされました'));
      if (cursor >= periods.length) return Promise.resolve();
      var idx = cursor++;
      var p = periods[idx];
      return fetchUsageHistoryJob(p.from, p.to, options).then(function (recs) {
        if (isCancelled()) return Promise.reject(new Error('処理がキャンセルされました'));
        chunks[idx] = recs;
        completedCount++;
        if (typeof options.onPeriodComplete === 'function' && !isCancelled()) {
          options.onPeriodComplete(completedCount, periods.length, p.label, recs.length);
        }
        return worker();
      });
    }

    var workers = [];
    for (var w = 0; w < concurrency; w++) {
      workers.push(worker());
    }

    return Promise.all(workers).then(function () {
      var all = [];
      for (var i = 0; i < chunks.length; i++) {
        var list = chunks[i] || [];
        for (var j = 0; j < list.length; j++) {
          all.push(list[j]);
        }
      }
      return all;
    });
  }

  /**
   * ユニークな userUniqueCode 群に対し、同時並列数 8 のキューで surname を取得する
   * ※ userUniqueCode のコロン ':' はエンコードせず生のまま渡す（事前に USER_CODE_RE で検証）
   */
  function fetchCardPassSurnames(userUniqueCodes, opts) {
    var options = opts || {};
    var concurrency = typeof options.concurrency === 'number' && options.concurrency > 0
      ? options.concurrency : CARD_PASS_CONCURRENCY;
    var isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : function () { return false; };
    var onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    var signal = options.signal || null;

    var validCodes = [];
    for (var i = 0; i < userUniqueCodes.length; i++) {
      var c = String(userUniqueCodes[i] || '').trim();
      if (USER_CODE_RE.test(c)) validCodes.push(c);
    }

    var total = validCodes.length;
    var surnameMap = {};
    var failedMap = {};
    var failedCount = 0;
    var completed = 0;
    var nextIndex = 0;

    if (total === 0) {
      return Promise.resolve({ surnameMap: surnameMap, failedMap: failedMap, failedCount: 0 });
    }

    function runWorker() {
      if (isCancelled() || nextIndex >= total) {
        return Promise.resolve();
      }
      var code = validCodes[nextIndex++];
      var url = '/api/users/' + code + '/card-pass';
      var fetchOpts = { credentials: 'include' };
      if (signal) fetchOpts.signal = signal;

      return fetch(url, fetchOpts)
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        })
        .then(function (data) {
          if (isCancelled()) return;
          var sName = (data && typeof data.surname === 'string') ? data.surname.trim() : '';
          var uId = (data && typeof data.userId === 'string') ? data.userId.trim() : '';
          var fName = (data && typeof data.firstName === 'string') ? data.firstName.trim() : '';
          var picked = '';
          if (sName && !classifyCounter(sName).isOther) {
            picked = sName;
          } else if (uId && !classifyCounter(uId).isOther) {
            picked = uId;
          } else if (fName && !classifyCounter(fName).isOther) {
            picked = fName;
          } else if (sName) {
            picked = sName;
          } else if (uId) {
            picked = uId;
          } else if (fName) {
            picked = fName;
          }
          if (picked !== '') {
            surnameMap[code] = picked;
          } else {
            failedCount++;
            failedMap[code] = true;
            surnameMap[code] = '';
          }
        })
        .catch(function (err) {
          if (isCancelled() || (err && err.name === 'AbortError')) return;
          failedCount++;
          failedMap[code] = true;
          surnameMap[code] = '';
        })
        .then(function () {
          if (isCancelled()) return Promise.resolve();
          completed++;
          if (onProgress && !isCancelled()) {
            onProgress(completed, total, failedCount);
          }
          return runWorker();
        });
    }

    var workerCount = Math.min(concurrency, total);
    var workers = [];
    for (var w = 0; w < workerCount; w++) {
      workers.push(runWorker());
    }

    return Promise.all(workers).then(function () {
      if (isCancelled()) {
        throw new Error('処理がキャンセルされました');
      }
      return { surnameMap: surnameMap, failedMap: failedMap, failedCount: failedCount };
    });
  }

  /**
   * 印刷プレビュー用HTMLを構築する（1ページ目: 料金一覧、2ページ目以降: 各窓口のご利用明細書）
   */
  function buildPrintViewHtml(params) {
    var year = params.year;
    var month = params.month;
    var issueDate = params.issueDate || formatWarekiDate(new Date());
    var collectionDate = params.collectionDate || '';
    var summary = params.summary;
    var assets = params.assets || D.invoiceAssets || {};
    var logoDataUri = assets.logoDataUri || '';
    var sealDataUri = assets.sealDataUri || '';

    var lastDay = new Date(year, month, 0).getDate();
    var periodText = year + '年' + month + '月1日～' + year + '年' + month + '月' + lastDay + '日';

    var selectedGroups = [];
    for (var i = 0; i < summary.groups.length; i++) {
      if (summary.groups[i].selected) {
        selectedGroups.push(summary.groups[i]);
      }
    }

    var html = [];
    html.push('<!DOCTYPE html>');
    html.push('<html lang="ja">');
    html.push('<head>');
    html.push('<meta charset="utf-8">');
    html.push('<title>まちのり 1日パス提携窓口 料金一覧・ご利用明細書 (' + year + '年' + month + '月分)</title>');
    html.push('<style>');
    html.push('* { box-sizing: border-box; }');
    html.push('body { margin: 0; padding: 0; font-family: "Meiryo", "Hiragino Kaku Gothic ProN", sans-serif; color: #222; background: #eef2f5; }');

    html.push('@media screen {');
    html.push('  .no-print-bar { position: sticky; top: 0; left: 0; right: 0; z-index: 10000; background: #1a3a60; color: #fff; padding: 10px 18px; display: flex; align-items: center; justify-content: space-between; box-shadow: 0 2px 8px rgba(0,0,0,0.25); }');
    html.push('  .no-print-bar .title { font-size: 15px; font-weight: bold; }');
    html.push('  .print-btn { padding: 7px 20px; font-size: 14px; font-weight: bold; border-radius: 4px; border: none; cursor: pointer; background: #0088cc; color: #fff; }');
    html.push('  .print-btn:hover { background: #006699; }');
    html.push('  .sheet-container { display: flex; flex-direction: column; align-items: center; padding: 20px 0; }');
    html.push('  .sheet { background: #fff; width: 210mm; min-height: 297mm; padding: 15mm 16mm; margin-bottom: 24px; box-shadow: 0 4px 12px rgba(0,0,0,0.15); }');
    html.push('}');

    html.push('@media print {');
    html.push('  @page { size: A4 portrait; margin: 12mm 14mm 12mm 14mm; }');
    html.push('  body { background: #fff; margin: 0; }');
    html.push('  .no-print-bar { display: none !important; }');
    html.push('  .sheet-container { display: block; padding: 0; }');
    html.push('  .sheet { width: 100%; min-height: auto; padding: 0; margin: 0; box-shadow: none; }');
    html.push('  .sheet + .sheet { page-break-before: always; break-before: page; }');
    html.push('  .doc-top-bar, .doc-title, .doc-sub-meta, .meisai-header, .notice-block, .summary-grid, .summary-box { break-inside: avoid; page-break-inside: avoid; }');
    html.push('  .detail-title { break-after: avoid; page-break-after: avoid; }');
    html.push('  table.detail-table tr, table.summary-table tr { break-inside: avoid; page-break-inside: avoid; }');
    html.push('  table.detail-table thead, table.summary-table thead { display: table-header-group; }');
    html.push('  [data-dbsext-upsell], [data-dbsext-original-view], [data-dbsext-launcher] { display: none !important; }');
    html.push('}');

    html.push('.doc-top-bar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }');
    html.push('.doc-logo { height: 38px; width: auto; object-fit: contain; }');
    html.push('.doc-title { font-size: 22px; font-weight: bold; letter-spacing: 3px; text-align: center; border-bottom: 2px solid #333; padding-bottom: 5px; margin: 6px 0 16px 0; }');
    html.push('.doc-sub-meta { display: flex; justify-content: space-between; font-size: 13px; margin-bottom: 12px; color: #333; }');

    html.push('table.summary-table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 8px; }');
    html.push('table.summary-table th, table.summary-table td { border: 1px solid #444; padding: 6px 8px; }');
    html.push('table.summary-table th { background: #f2f4f7; text-align: center; font-weight: bold; }');
    html.push('table.summary-table td.num { text-align: right; font-variant-numeric: tabular-nums; }');
    html.push('table.summary-table td.center { text-align: center; }');
    html.push('table.summary-table tr.total-row td { background: #f7f9fc; font-weight: bold; border-top: 2px solid #333; }');

    html.push('.breakdown-wrap { margin-top: 20px; width: 65%; margin-left: auto; }');
    html.push('.breakdown-title { font-size: 13px; font-weight: bold; margin-bottom: 6px; border-left: 4px solid #0b5cab; padding-left: 8px; }');

    html.push('.stmt-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 14px; }');
    html.push('.stmt-to-box { flex: 1; }');
    html.push('.stmt-to-code { font-size: 12px; color: #555; margin-bottom: 4px; }');
    html.push('.stmt-to-name { font-size: 18px; font-weight: bold; border-bottom: 1.5px solid #333; padding-bottom: 4px; display: inline-block; min-width: 240px; }');
    html.push('.stmt-issuer { position: relative; min-width: 265px; font-size: 11.5px; line-height: 1.5; text-align: right; }');
    html.push('.stmt-issuer-text { position: relative; z-index: 2; }');
    html.push('.stmt-seal { position: absolute; right: 4px; top: 38px; width: 78px; height: 62px; opacity: 0.82; pointer-events: none; z-index: 1; object-fit: fill; }');
    html.push('.stmt-notice { font-size: 12.5px; line-height: 1.65; margin: 10px 0 14px 0; padding: 8px 12px; background: #f9fbfd; border: 1px solid #d5e1ee; border-radius: 4px; }');
    html.push('.stmt-bank { margin-top: 6px; font-size: 11.5px; color: #333; }');

    html.push('table.amount-summary { width: 100%; border-collapse: collapse; margin-bottom: 14px; font-size: 12.5px; }');
    html.push('table.amount-summary th, table.amount-summary td { border: 1px solid #444; padding: 6px 10px; }');
    html.push('table.amount-summary th { background: #f2f4f7; width: 32%; text-align: left; font-weight: bold; }');
    html.push('table.amount-summary td.amount-main { font-size: 15px; font-weight: bold; }');
    html.push('.tax-note { font-size: 11px; font-weight: normal; color: #444; margin-left: 10px; }');

    html.push('table.detail-table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 6px; }');
    html.push('table.detail-table th, table.detail-table td { border: 1px solid #555; padding: 4px 7px; height: 24px; }');
    html.push('table.detail-table th { background: #f0f0f0; text-align: center; font-weight: bold; }');
    html.push('table.detail-table td.num { text-align: right; font-variant-numeric: tabular-nums; }');
    html.push('table.detail-table td.center { text-align: center; }');
    html.push('table.detail-table tr.detail-total-row td { background: #f7f9fc; font-weight: bold; border-top: 2px solid #333; }');
    html.push('.page-label { font-size: 11px; color: #666; text-align: right; margin-top: 4px; }');
    html.push('</style>');
    html.push('</head>');
    html.push('<body>');

    html.push('<div class="no-print-bar">');
    html.push('  <div class="title">まちのり 1日パス提携窓口 料金一覧・ご利用明細書 (' + year + '年' + month + '月分 / ' + selectedGroups.length + '窓口)</div>');
    html.push('  <div><button type="button" class="print-btn" data-odp-action="print">🖨️ 印刷 (PDF保存)</button></div>');
    html.push('</div>');

    html.push('<div class="sheet-container">');

    // -------------------------------------------------------------
    // 1ページ目：料金一覧
    // -------------------------------------------------------------
    html.push('<div class="sheet" data-odp-sheet="summary">');
    html.push('  <div class="doc-top-bar">');
    if (logoDataUri) {
      html.push('    <img src="' + logoDataUri + '" alt="まちのり" class="doc-logo">');
    } else {
      html.push('    <div style="font-weight:bold;font-size:15px;">シェアサイクル まちのり</div>');
    }
    html.push('    <div style="font-size:12px;color:#444;">発行日：' + escapeHtml(issueDate) + '</div>');
    html.push('  </div>');
    html.push('  <div class="doc-title">料　金　一　覧</div>');
    html.push('  <div class="doc-sub-meta">');
    html.push('    <div>ご利用期間：<strong>' + escapeHtml(periodText) + '</strong></div>');
    html.push('    <div>対象：1日パス提携窓口（' + year + '年' + month + '月分）</div>');
    html.push('  </div>');

    html.push('  <table class="summary-table">');
    html.push('    <thead>');
    html.push('      <tr>');
    html.push('        <th style="width:7%;">番号</th>');
    html.push('        <th style="width:31%;">施設名</th>');
    html.push('        <th style="width:9%;">区分</th>');
    html.push('        <th style="width:10%;">利用件数</th>');
    html.push('        <th style="width:14%;">窓口預り金</th>');
    html.push('        <th style="width:14%;">提携分インセンティブ</th>');
    html.push('        <th style="width:15%;">合計（事務局受取金）</th>');
    html.push('      </tr>');
    html.push('    </thead>');
    html.push('    <tbody>');

    for (var sIdx = 0; sIdx < selectedGroups.length; sIdx++) {
      var sg = selectedGroups[sIdx];
      var payLabel = sg.payType === 'transfer' ? '振込' : '現金';
      html.push('      <tr>');
      html.push('        <td class="center">' + escapeHtml(sg.code) + '</td>');
      html.push('        <td>' + escapeHtml(sg.name) + '</td>');
      html.push('        <td class="center">' + payLabel + '</td>');
      html.push('        <td class="num">' + formatMoney(sg.count) + '</td>');
      html.push('        <td class="num">￥' + formatMoney(sg.depositTotal) + '</td>');
      html.push('        <td class="num">￥' + formatMoney(sg.incentive) + '</td>');
      html.push('        <td class="num">￥' + formatMoney(sg.officeTotal) + '</td>');
      html.push('      </tr>');
    }

    html.push('      <tr class="total-row">');
    html.push('        <td colspan="3" class="center">合　計</td>');
    html.push('        <td class="num">' + formatMoney(summary.totals.count) + '</td>');
    html.push('        <td class="num">￥' + formatMoney(summary.totals.depositTotal) + '</td>');
    html.push('        <td class="num">￥' + formatMoney(summary.totals.incentive) + '</td>');
    html.push('        <td class="num">￥' + formatMoney(summary.totals.officeTotal) + '</td>');
    html.push('      </tr>');
    html.push('    </tbody>');
    html.push('  </table>');

    html.push('  <div class="breakdown-wrap">');
    html.push('    <div class="breakdown-title">振込・現金 内訳</div>');
    html.push('    <table class="summary-table">');
    html.push('      <thead>');
    html.push('        <tr>');
    html.push('          <th style="width:24%;">支払区分</th>');
    html.push('          <th style="width:16%;">利用件数</th>');
    html.push('          <th style="width:20%;">窓口預り金</th>');
    html.push('          <th style="width:20%;">インセンティブ</th>');
    html.push('          <th style="width:20%;">事務局受取金</th>');
    html.push('        </tr>');
    html.push('      </thead>');
    html.push('      <tbody>');
    html.push('        <tr>');
    html.push('          <td class="center">振込</td>');
    html.push('          <td class="num">' + formatMoney(summary.totals.transfer.count) + '</td>');
    html.push('          <td class="num">￥' + formatMoney(summary.totals.transfer.depositTotal) + '</td>');
    html.push('          <td class="num">￥' + formatMoney(summary.totals.transfer.incentive) + '</td>');
    html.push('          <td class="num">￥' + formatMoney(summary.totals.transfer.officeTotal) + '</td>');
    html.push('        </tr>');
    html.push('        <tr>');
    html.push('          <td class="center">現金（集金）</td>');
    html.push('          <td class="num">' + formatMoney(summary.totals.cash.count) + '</td>');
    html.push('          <td class="num">￥' + formatMoney(summary.totals.cash.depositTotal) + '</td>');
    html.push('          <td class="num">￥' + formatMoney(summary.totals.cash.incentive) + '</td>');
    html.push('          <td class="num">￥' + formatMoney(summary.totals.cash.officeTotal) + '</td>');
    html.push('        </tr>');
    html.push('        <tr class="total-row">');
    html.push('          <td class="center">総計</td>');
    html.push('          <td class="num">' + formatMoney(summary.totals.count) + '</td>');
    html.push('          <td class="num">￥' + formatMoney(summary.totals.depositTotal) + '</td>');
    html.push('          <td class="num">￥' + formatMoney(summary.totals.incentive) + '</td>');
    html.push('          <td class="num">￥' + formatMoney(summary.totals.officeTotal) + '</td>');
    html.push('        </tr>');
    html.push('      </tbody>');
    html.push('    </table>');
    html.push('  </div>');
    html.push('</div>');

    // -------------------------------------------------------------
    // 2ページ目以降：各窓口の「まちのり ご利用明細書」
    // -------------------------------------------------------------
    var FIRST_PAGE_ROWS = 20;
    var NEXT_PAGE_ROWS = 34;

    for (var gIdx = 0; gIdx < selectedGroups.length; gIdx++) {
      var grp = selectedGroups[gIdx];
      var rows = grp.items || [];
      var pages = [];
      if (rows.length <= FIRST_PAGE_ROWS) {
        pages.push({ startNo: 1, rows: rows });
      } else {
        pages.push({ startNo: 1, rows: rows.slice(0, FIRST_PAGE_ROWS) });
        var cursor = FIRST_PAGE_ROWS;
        while (cursor < rows.length) {
          pages.push({ startNo: cursor + 1, rows: rows.slice(cursor, cursor + NEXT_PAGE_ROWS) });
          cursor += NEXT_PAGE_ROWS;
        }
      }

      var noticeText = grp.payType === 'transfer'
        ? 'ご利用して頂きました下記金額を弊社指定口座にお振込み頂きますよう、よろしくお願い申し上げます。'
        : 'お預かりいただいております下記金額(事務局受取金)を ' + (collectionDate || '指定日') + ' に集金にお伺いしますので、ご用意くださいますよう、よろしくお願い申し上げます。';

      var feeLabel = grp.feeRate > 0 ? '手数料' + Math.round(grp.feeRate * 100) + '%' : '手数料0%';

      for (var pIdx = 0; pIdx < pages.length; pIdx++) {
        var pageObj = pages[pIdx];
        var isFirstPage = pIdx === 0;
        var isLastPage = pIdx === pages.length - 1;
        var pageSuffix = pages.length > 1 ? ' (' + (pIdx + 1) + '/' + pages.length + ')' : '';

        html.push('<div class="sheet" data-odp-sheet="detail" data-odp-code="' + escapeHtml(grp.code) + '">');
        html.push('  <div class="doc-top-bar">');
        if (logoDataUri) {
          html.push('    <img src="' + logoDataUri + '" alt="まちのり" class="doc-logo">');
        } else {
          html.push('    <div style="font-weight:bold;font-size:15px;">金沢市公共シェアサイクル まちのり</div>');
        }
        html.push('    <div style="font-size:12px;color:#444;">発行日：' + escapeHtml(issueDate) + escapeHtml(pageSuffix) + '</div>');
        html.push('  </div>');

        html.push('  <div class="doc-title">まちのり ご利用明細書</div>');

        if (isFirstPage) {
          html.push('  <div class="stmt-header">');
          html.push('    <div class="stmt-to-box">');
          html.push('      <div class="stmt-to-code">番号：' + escapeHtml(grp.code) + '</div>');
          html.push('      <div class="stmt-to-name">' + escapeHtml(grp.name) + ' 御中</div>');
          html.push('    </div>');
          html.push('    <div class="stmt-issuer">');
          if (sealDataUri) {
            html.push('      <img src="' + sealDataUri + '" alt="印" class="stmt-seal">');
          }
          html.push('      <div class="stmt-issuer-text">');
          html.push('        <div style="font-weight:bold;font-size:12.5px;">金沢市公共シェアサイクル まちのり事務局</div>');
          html.push('        <div>金沢市此花町3-2 ライブ1ビル1階</div>');
          html.push('        <div>TEL：076-255-1747/FAX：076-255-1757</div>');
          html.push('        <div>登録番号T6-2200-0100-5078</div>');
          html.push('        <div>（㈱日本海コンサルタント）</div>');
          html.push('      </div>');
          html.push('    </div>');
          html.push('  </div>');

          html.push('  <div class="stmt-notice">');
          html.push('    <div>' + escapeHtml(noticeText) + '</div>');
          if (grp.payType === 'transfer') {
            html.push('    <div class="stmt-bank">振込先：<strong>北國銀行　増泉支店　普通預金：10073</strong>　口座名義：<strong>（㈱）日本海コンサルタント</strong></div>');
          }
          html.push('  </div>');

          html.push('  <table class="amount-summary">');
          html.push('    <tbody>');
          html.push('      <tr>');
          html.push('        <th>ご利用期間</th>');
          html.push('        <td>' + escapeHtml(periodText) + '（利用件数：' + formatMoney(grp.count) + ' 件）</td>');
          html.push('      </tr>');
          html.push('      <tr>');
          html.push('        <th>事務局受取金合計</th>');
          html.push('        <td class="amount-main">￥' + formatMoney(grp.officeTotal) + '-<span class="tax-note">（10%標準対象・内消費税額 ￥' + formatMoney(grp.officeTax) + '）</span></td>');
          html.push('      </tr>');
          html.push('      <tr>');
          html.push('        <th>提携窓口受取金合計</th>');
          html.push('        <td class="amount-main">￥' + formatMoney(grp.incentive) + '-<span class="tax-note">（' + escapeHtml(feeLabel) + '・内消費税額 ￥' + formatMoney(grp.incentiveTax) + '）</span></td>');
          html.push('      </tr>');
          html.push('    </tbody>');
          html.push('  </table>');
        } else {
          html.push('  <div class="doc-sub-meta">');
          html.push('    <div><strong>番号：' + escapeHtml(grp.code) + '　' + escapeHtml(grp.name) + ' 御中</strong></div>');
          html.push('    <div>ご利用期間：' + escapeHtml(periodText) + '</div>');
          html.push('  </div>');
        }

        html.push('  <table class="detail-table">');
        html.push('    <thead>');
        html.push('      <tr>');
        html.push('        <th style="width:7%;">No</th>');
        html.push('        <th style="width:15%;">購入日</th>');
        html.push('        <th style="width:28%;">ユーザーID：No</th>');
        html.push('        <th style="width:15%;">基本料金</th>');
        html.push('        <th style="width:17%;">提携窓口預り金</th>');
        html.push('        <th style="width:18%;">備考</th>');
        html.push('      </tr>');
        html.push('    </thead>');
        html.push('    <tbody>');

        if (pageObj.rows.length === 0) {
          html.push('      <tr><td colspan="6" class="center" style="color:#666;">対象期間の利用はありません</td></tr>');
        } else {
          for (var rIdx = 0; rIdx < pageObj.rows.length; rIdx++) {
            var item = pageObj.rows[rIdx];
            var rowNo = pageObj.startNo + rIdx;
            html.push('      <tr>');
            html.push('        <td class="center">' + rowNo + '</td>');
            html.push('        <td class="center">' + escapeHtml(item.purchaseDate) + '</td>');
            html.push('        <td>' + escapeHtml(item.surname) + '</td>');
            html.push('        <td class="num">￥' + formatMoney(item.unitPrice) + '</td>');
            html.push('        <td class="num">￥' + formatMoney(item.unitPrice) + '</td>');
            html.push('        <td>' + escapeHtml(item.note || '') + '</td>');
            html.push('      </tr>');
          }
        }

        if (isLastPage) {
          html.push('      <tr class="detail-total-row">');
          html.push('        <td colspan="3" class="center">合　計（' + formatMoney(grp.count) + ' 件）</td>');
          html.push('        <td class="num">￥' + formatMoney(grp.depositTotal) + '</td>');
          html.push('        <td class="num">￥' + formatMoney(grp.depositTotal) + '</td>');
          html.push('        <td></td>');
          html.push('      </tr>');
        }

        html.push('    </tbody>');
        html.push('  </table>');
        if (pages.length > 1) {
          html.push('  <div class="page-label">' + escapeHtml(grp.name) + ' ' + (pIdx + 1) + ' / ' + pages.length + ' ページ</div>');
        }
        html.push('</div>');
      }
    }

    html.push('</div>');
    html.push('</body>');
    html.push('</html>');

    return html.join('\n');
  }

  function bindPreviewWindowEvents(previewWin) {
    if (!previewWin || !previewWin.document) return;
    var doc = previewWin.document;
    var printBtn = doc.querySelector('[data-odp-action="print"]');
    if (printBtn) {
      csvExportBtn.addEventListener('click', function () {
      var effectiveSelected = {};
      var tempSummary = computeSummary(state.items, state.selectedCounters);
      for (var i = 0; i < tempSummary.groups.length; i++) {
        var g = tempSummary.groups[i];
        effectiveSelected[g.code] = !!state.selectedCounters[g.code] && (!state.hideZeroCounters || g.count > 0);
      }
      var finalSummary = computeSummary(state.items, effectiveSelected);
      var csv = buildCsvContent(finalSummary, effectiveSelected);
      var fname = '1日パス窓口利用明細_' + state.year + '年' + pad2(state.month) + '月.csv';
      downloadCsv(fname, csv);
    });

    printBtn.addEventListener('click', function () {
        previewWin.focus();
        setTimeout(function () {
          previewWin.print();
        }, 50);
      });
    }
  }

  function ensureModalStyle() {
    if (typeof document === 'undefined' || document.querySelector('[' + STYLE_ATTR + ']')) return;
    var style = document.createElement('style');
    style.setAttribute(STYLE_ATTR, '1');
    style.textContent = [
      '[' + MODAL_ATTR + '] { position: fixed; inset: 0; z-index: 999999; background: rgba(15, 23, 42, 0.55); display: flex; align-items: center; justify-content: center; padding: 16px; font-family: "Meiryo", "Hiragino Kaku Gothic ProN", sans-serif; }',
      '[' + MODAL_ATTR + '] .odp-dialog { background: #fff; color: #222; border-radius: 10px; width: min(1020px, 96vw); max-height: 92vh; display: flex; flex-direction: column; box-shadow: 0 18px 50px rgba(0,0,0,0.28); overflow: hidden; }',
      '[' + MODAL_ATTR + '] .odp-header { display: flex; align-items: center; justify-content: space-between; padding: 14px 20px; background: #0b5cab; color: #fff; }',
      '[' + MODAL_ATTR + '] .odp-header h3 { margin: 0; font-size: 17px; }',
      '[' + MODAL_ATTR + '] .odp-close { background: transparent; border: 1px solid rgba(255,255,255,0.6); color: #fff; border-radius: 4px; padding: 4px 12px; cursor: pointer; font-weight: bold; }',
      '[' + MODAL_ATTR + '] .odp-body { padding: 16px 20px; overflow-y: auto; flex: 1; }',
      '[' + MODAL_ATTR + '] .odp-controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; background: #f5f8fc; border: 1px solid #d9e5f3; border-radius: 6px; padding: 12px 14px; margin-bottom: 12px; }',
      '[' + MODAL_ATTR + '] .odp-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; font-weight: bold; color: #334155; }',
      '[' + MODAL_ATTR + '] .odp-field input, [' + MODAL_ATTR + '] .odp-field select { padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 4px; font-size: 13px; background: #fff; color: #111; }',
      '[' + MODAL_ATTR + '] .odp-btn { padding: 7px 14px; border-radius: 4px; border: 1px solid #cbd5e1; background: #fff; color: #1e293b; font-size: 13px; font-weight: bold; cursor: pointer; }',
      '[' + MODAL_ATTR + '] .odp-btn:hover { background: #f1f5f9; }',
      '[' + MODAL_ATTR + '] .odp-btn-primary { background: #0b5cab; color: #fff; border-color: #0b5cab; }',
      '[' + MODAL_ATTR + '] .odp-btn-primary:hover { background: #083f75; }',
      '[' + MODAL_ATTR + '] .odp-btn-accent { background: #0f766e; color: #fff; border-color: #0f766e; }',
      '[' + MODAL_ATTR + '] .odp-btn-accent:hover { background: #115e59; }',
      '[' + MODAL_ATTR + '] .odp-btn:disabled { opacity: 0.55; cursor: not-allowed; }',
      '[' + MODAL_ATTR + '] .odp-progress-wrap { display: none; margin-bottom: 10px; background: #e2e8f0; border-radius: 6px; height: 12px; overflow: hidden; }',
      '[' + MODAL_ATTR + '] .odp-progress-bar { width: 0%; height: 100%; background: linear-gradient(90deg, #0b5cab, #0f766e); transition: width 0.2s ease; }',
      '[' + MODAL_ATTR + '] .odp-status { font-size: 13px; color: #334155; margin-bottom: 12px; min-height: 20px; }',
      '[' + MODAL_ATTR + '] .odp-summary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin-bottom: 14px; }',
      '[' + MODAL_ATTR + '] .odp-kpi { background: #f8fafc; border: 1px solid #dbe4ee; border-radius: 6px; padding: 8px 10px; }',
      '[' + MODAL_ATTR + '] .odp-kpi-label { font-size: 11px; color: #64748b; }',
      '[' + MODAL_ATTR + '] .odp-kpi-val { font-size: 15px; font-weight: bold; color: #0f172a; margin-top: 2px; }',
      '[' + MODAL_ATTR + '] .odp-section { border: 1px solid #dbe4ee; border-radius: 6px; padding: 12px; margin-bottom: 14px; background: #fff; }',
      '[' + MODAL_ATTR + '] .odp-section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }',
      '[' + MODAL_ATTR + '] .odp-section-title { font-size: 14px; font-weight: bold; color: #0b5cab; }',
      '[' + MODAL_ATTR + '] .odp-table-wrap { max-height: 260px; overflow: auto; border: 1px solid #e2e8f0; border-radius: 4px; }',
      '[' + MODAL_ATTR + '] table.odp-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }',
      '[' + MODAL_ATTR + '] table.odp-table th, [' + MODAL_ATTR + '] table.odp-table td { border-bottom: 1px solid #e2e8f0; padding: 6px 8px; text-align: left; white-space: nowrap; }',
      '[' + MODAL_ATTR + '] table.odp-table th { position: sticky; top: 0; background: #f1f5f9; font-weight: bold; z-index: 1; }',
      '[' + MODAL_ATTR + '] table.odp-table td.num { text-align: right; font-variant-numeric: tabular-nums; }',
      '[' + MODAL_ATTR + '] .odp-badge { display: inline-block; padding: 2px 7px; border-radius: 10px; font-size: 11px; font-weight: bold; }',
      '[' + MODAL_ATTR + '] .odp-badge-cash { background: #e0f2fe; color: #0369a1; }',
      '[' + MODAL_ATTR + '] .odp-badge-transfer { background: #fef3c7; color: #92400e; }',
      '[' + MODAL_ATTR + '] .odp-badge-tourist { background: #dcfce7; color: #166534; }',
      '[' + MODAL_ATTR + '] .odp-cache-badge { display: none; font-size: 12px; padding: 5px 10px; border-radius: 4px; line-height: 1.4; }',
      '[' + MODAL_ATTR + '] .odp-cache-badge-info { background: #eff6ff; border: 1px solid #bfdbfe; color: #1e40af; }',
      '[' + MODAL_ATTR + '] .odp-cache-badge-warn { background: #fffbeb; border: 1px solid #f59e0b; color: #b45309; font-weight: bold; }',
      '[' + MODAL_ATTR + '] .odp-footer { display: flex; justify-content: flex-end; gap: 10px; padding: 12px 20px; border-top: 1px solid #e2e8f0; background: #f8fafc; }'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function toSafeErrorSummary(err) {
    if (!err) return 'データ取得に失敗しました';
    var msg = typeof err.message === 'string' ? err.message : '';
    var safePrefixes = [
      '金沢エリア単独選択時のみ',
      '検索期間フォーマットが不正です',
      '利用履歴ジョブ開始に失敗しました',
      '利用履歴ジョブIDが取得できませんでした',
      'ジョブ照会に失敗しました',
      '履歴応答形式が不正です',
      '利用履歴ジョブが失敗しました',
      '利用履歴ジョブ待機がタイムアウトしました',
      '処理がキャンセルされました'
    ];
    for (var i = 0; i < safePrefixes.length; i++) {
      if (msg.indexOf(safePrefixes[i]) === 0) {
        return msg.split(/[\r\n]/)[0].slice(0, 120);
      }
    }
    if (msg.indexOf('窓口販売パスユーザ利用履歴が見つかりませんでした') !== -1) {
      return msg.split(/[\r\n]/)[0].slice(0, 120);
    }
    return 'データ取得に失敗しました';
  }

  function closeModal() {
    activeSessionGen++;
    if (activeSession) {
      if (activeSession.state) {
        activeSession.state.cancelled = true;
      }
      if (Array.isArray(activeSession.timers)) {
        for (var t = 0; t < activeSession.timers.length; t++) {
          clearTimeout(activeSession.timers[t]);
        }
        activeSession.timers = [];
      }
      if (activeSession.abortController && typeof activeSession.abortController.abort === 'function') {
        try {
          activeSession.abortController.abort();
        } catch (e) {}
      }
      if (activeSession.onKeyDown && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', activeSession.onKeyDown);
      }
      activeSession = null;
    }
    if (typeof document === 'undefined') return;
    var existing = document.querySelector('[' + MODAL_ATTR + ']');
    if (existing && existing.parentNode) {
      runSafeDom('oneDayPassInvoices.removeModal', function () {
        existing.parentNode.removeChild(existing); // dbsext:own-ui
      });
    }
  }

  function removeModal() {
    closeModal();
  }

  function clearChildren(node) {
    while (node && node.firstChild) {
      node.removeChild(node.firstChild); // dbsext:own-ui
    }
  }

  function showInvoiceModal() {
    if (typeof document === 'undefined' || !document.body) return;
    closeModal();
    ensureModalStyle();

    var myGen = ++activeSessionGen;
    var now = new Date();
    var defYear = now.getFullYear();
    var defMonth = now.getMonth();
    if (defMonth === 0) {
      defMonth = 12;
      defYear--;
    }

    var prefs = loadPrefs();
    var state = {
      year: defYear,
      month: defMonth,
      items: [],
      loaded: false,
      cancelled: false,
      cacheMeta: null,
      hideZeroCounters: prefs.hideZeroCounters,
      selectedCounters: {},
      machinoriChecked: {}
    };
    for (var i = 0; i < COUNTER_MASTER.length; i++) {
      state.selectedCounters[COUNTER_MASTER[i].code] = ENABLE_INVOICE_PRINT_UI ? true : !COUNTER_MASTER[i].isOther;
    }

    var session = {
      gen: myGen,
      state: state,
      timers: [],
      abortController: null,
      onKeyDown: null
    };
    activeSession = session;

    var overlay = document.createElement('div');
    overlay.setAttribute(MODAL_ATTR, '1');
    overlay.addEventListener('click', function (e) {
      if (e && e.target === overlay) closeModal();
    });

    session.onKeyDown = function (e) {
      if (e && e.key === 'Escape') closeModal();
    };
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', session.onKeyDown);
    }

    var dialog = document.createElement('div');
    dialog.className = 'odp-dialog';

    var header = document.createElement('div');
    header.className = 'odp-header';
    var hTitle = document.createElement('h3');
    hTitle.textContent = ENABLE_INVOICE_PRINT_UI
      ? '金沢 1日パス提携窓口 利用明細書・料金一覧発行'
      : '金沢 1日パス提携窓口 利用明細データ抽出';
    var closeTopBtn = document.createElement('button');
    closeTopBtn.type = 'button';
    closeTopBtn.className = 'odp-close';
    closeTopBtn.textContent = '閉じる';
    closeTopBtn.addEventListener('click', closeModal);
    header.appendChild(hTitle);
    header.appendChild(closeTopBtn);
    dialog.appendChild(header);

    var body = document.createElement('div');
    body.className = 'odp-body';

    // --- 検索・発行条件バー ---
    var controls = document.createElement('div');
    controls.className = 'odp-controls';

    var yearField = document.createElement('label');
    yearField.className = 'odp-field';
    yearField.textContent = '対象年';
    var selectYear = document.createElement('select');
    for (var y = now.getFullYear(); y >= now.getFullYear() - 2; y--) {
      var optY = document.createElement('option');
      optY.value = String(y);
      optY.textContent = y + '年';
      if (y === defYear) optY.selected = true;
      selectYear.appendChild(optY);
    }
    yearField.appendChild(selectYear);

    var monthField = document.createElement('label');
    monthField.className = 'odp-field';
    monthField.textContent = '対象月';
    var selectMonth = document.createElement('select');
    for (var m = 1; m <= 12; m++) {
      var optM = document.createElement('option');
      optM.value = String(m);
      optM.textContent = m + '月分';
      if (m === defMonth) optM.selected = true;
      selectMonth.appendChild(optM);
    }
    monthField.appendChild(selectMonth);

    var issueField = document.createElement('label');
    issueField.className = 'odp-field';
    issueField.textContent = '発行日（和暦/西暦）';
    var issueInput = document.createElement('input');
    issueInput.type = 'text';
    issueInput.value = formatWarekiDate(now);
    issueInput.style.width = '155px';
    issueField.appendChild(issueInput);

    var collectField = document.createElement('label');
    collectField.className = 'odp-field';
    collectField.textContent = '集金日';
    var collectInput = document.createElement('input');
    collectInput.type = 'text';
    collectInput.placeholder = '例：11/17(火)';
    collectInput.value = prefs.collectionDate || '';
    collectInput.style.width = '130px';
    collectField.appendChild(collectInput);

    var fetchBtn = document.createElement('button');
    fetchBtn.type = 'button';
    fetchBtn.className = 'odp-btn odp-btn-primary';
    fetchBtn.textContent = 'データ取得';

    var cacheBadge = document.createElement('span');
    cacheBadge.className = 'odp-cache-badge';

    controls.appendChild(yearField);
    controls.appendChild(monthField);
    if (ENABLE_INVOICE_PRINT_UI) {
      controls.appendChild(issueField);
      controls.appendChild(collectField);
    }
    controls.appendChild(fetchBtn);
    controls.appendChild(cacheBadge);
    body.appendChild(controls);

    var progressWrap = document.createElement('div');
    progressWrap.className = 'odp-progress-wrap';
    var progressBar = document.createElement('div');
    progressBar.className = 'odp-progress-bar';
    progressWrap.appendChild(progressBar);
    body.appendChild(progressWrap);

    var defaultPromptText = ENABLE_INVOICE_PRINT_UI
      ? '対象年月・発行日・集金日を確認し「データ取得」を押してください。'
      : '対象年月を確認し「データ取得」を押してください。';

    var statusEl = document.createElement('div');
    statusEl.className = 'odp-status';
    statusEl.textContent = defaultPromptText;
    body.appendChild(statusEl);

    var workspace = document.createElement('div');
    workspace.style.display = 'none';
    body.appendChild(workspace);

    // サマリ領域
    var summaryGrid = document.createElement('div');
    summaryGrid.className = 'odp-summary-grid';
    if (ENABLE_INVOICE_PRINT_UI) {
      workspace.appendChild(summaryGrid);
    }

    // 窓口照会失敗（保留）セクション
    var failedSection = document.createElement('div');
    failedSection.className = 'odp-section';
    failedSection.style.display = 'none';
    failedSection.style.borderColor = '#f59e0b';
    failedSection.style.background = '#fffbeb';
    var failedHead = document.createElement('div');
    failedHead.className = 'odp-section-head';
    var failedTitle = document.createElement('div');
    failedTitle.className = 'odp-section-title';
    failedTitle.style.color = '#b45309';
    failedTitle.textContent = '⚠️ 窓口照会失敗（保留）';
    failedHead.appendChild(failedTitle);
    failedSection.appendChild(failedHead);

    var failedDesc = document.createElement('div');
    failedDesc.style.fontSize = '12.5px';
    failedDesc.style.color = '#92400e';
    failedDesc.style.marginBottom = '8px';
    failedDesc.textContent = '窓口情報の照会に失敗、または surname が欠落したため、自動集計・初期発行対象から除外し保留としています。';
    failedSection.appendChild(failedDesc);

    var failedTableWrap = document.createElement('div');
    failedTableWrap.className = 'odp-table-wrap';
    failedSection.appendChild(failedTableWrap);
    workspace.appendChild(failedSection);

    // 窓口一覧セクション
    var counterSection = document.createElement('div');
    counterSection.className = 'odp-section';
    var counterHead = document.createElement('div');
    counterHead.className = 'odp-section-head';
    var counterTitle = document.createElement('div');
    counterTitle.className = 'odp-section-title';
    counterTitle.textContent = '提携窓口一覧（出力対象選択）';
    var counterTools = document.createElement('div');
    counterTools.style.display = 'flex';
    counterTools.style.gap = '8px';
    counterTools.style.alignItems = 'center';

    var btnSelectAll = document.createElement('button');
    btnSelectAll.type = 'button';
    btnSelectAll.className = 'odp-btn';
    btnSelectAll.textContent = '全選択';
    var btnDeselectAll = document.createElement('button');
    btnDeselectAll.type = 'button';
    btnDeselectAll.className = 'odp-btn';
    btnDeselectAll.textContent = '全解除';
    var hideZeroLbl = document.createElement('label');
    hideZeroLbl.style.fontSize = '12.5px';
    hideZeroLbl.style.cursor = 'pointer';
    var hideZeroCb = document.createElement('input');
    hideZeroCb.type = 'checkbox';
    hideZeroCb.checked = state.hideZeroCounters;
    hideZeroLbl.appendChild(hideZeroCb);
    hideZeroLbl.appendChild(document.createTextNode(' 0件窓口を非表示'));

    counterTools.appendChild(btnSelectAll);
    counterTools.appendChild(btnDeselectAll);
    counterTools.appendChild(hideZeroLbl);
    counterHead.appendChild(counterTitle);
    counterHead.appendChild(counterTools);
    counterSection.appendChild(counterHead);

    var counterTableWrap = document.createElement('div');
    counterTableWrap.className = 'odp-table-wrap';
    counterSection.appendChild(counterTableWrap);
    workspace.appendChild(counterSection);

    // 新日本ツーリスト振分セクション
    var touristSection = document.createElement('div');
    touristSection.className = 'odp-section';
    var touristHead = document.createElement('div');
    touristHead.className = 'odp-section-head';
    var touristTitle = document.createElement('div');
    touristTitle.className = 'odp-section-title';
    touristTitle.textContent = '新日本ツーリスト振分（Machinori_ 対象）';
    touristHead.appendChild(touristTitle);
    touristSection.appendChild(touristHead);

    var touristControls = document.createElement('div');
    touristControls.style.display = 'flex';
    touristControls.style.flexWrap = 'wrap';
    touristControls.style.gap = '8px';
    touristControls.style.marginBottom = '8px';
    touristControls.style.alignItems = 'center';

    var serialInput = document.createElement('input');
    serialInput.type = 'text';
    serialInput.placeholder = '連番範囲（例：12266-12346, 12350）';
    serialInput.style.padding = '6px 8px';
    serialInput.style.border = '1px solid #cbd5e1';
    serialInput.style.borderRadius = '4px';
    serialInput.style.width = '250px';

    var btnSelectRange = document.createElement('button');
    btnSelectRange.type = 'button';
    btnSelectRange.className = 'odp-btn';
    btnSelectRange.textContent = '範囲選択';

    var btnAssignTourist = document.createElement('button');
    btnAssignTourist.type = 'button';
    btnAssignTourist.className = 'odp-btn odp-btn-accent';
    btnAssignTourist.textContent = '新日本ツーリスト（1,430円・振込）へ振分';

    var btnRevertOffice = document.createElement('button');
    btnRevertOffice.type = 'button';
    btnRevertOffice.className = 'odp-btn';
    btnRevertOffice.textContent = '事務局へ戻す';

    var touristMsg = document.createElement('span');
    touristMsg.style.fontSize = '12px';
    touristMsg.style.color = '#475569';

    touristControls.appendChild(serialInput);
    touristControls.appendChild(btnSelectRange);
    touristControls.appendChild(btnAssignTourist);
    touristControls.appendChild(btnRevertOffice);
    touristControls.appendChild(touristMsg);
    touristSection.appendChild(touristControls);

    var touristTableWrap = document.createElement('div');
    touristTableWrap.className = 'odp-table-wrap';
    touristSection.appendChild(touristTableWrap);
    if (ENABLE_INVOICE_PRINT_UI) {
      workspace.appendChild(touristSection);
    }

    // クルーズターミナル単価切替セクション
    var cruiseSection = document.createElement('div');
    cruiseSection.className = 'odp-section';
    var cruiseHead = document.createElement('div');
    cruiseHead.className = 'odp-section-head';
    var cruiseTitle = document.createElement('div');
    cruiseTitle.className = 'odp-section-title';
    cruiseTitle.textContent = '金沢港クルーズターミナル 単価切替（1,650円 ⇔ 1,000円）';
    cruiseHead.appendChild(cruiseTitle);
    cruiseSection.appendChild(cruiseHead);

    var cruiseTableWrap = document.createElement('div');
    cruiseTableWrap.className = 'odp-table-wrap';
    cruiseSection.appendChild(cruiseTableWrap);
    if (ENABLE_INVOICE_PRINT_UI) {
      workspace.appendChild(cruiseSection);
    }

    dialog.appendChild(body);

    // フッター
    var footer = document.createElement('div');
    footer.className = 'odp-footer';
    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'odp-btn';
    cancelBtn.textContent = '閉じる';
    cancelBtn.addEventListener('click', closeModal);

    var printBtn = document.createElement('button');
    printBtn.type = 'button';
    printBtn.className = 'odp-btn odp-btn-primary';
    printBtn.textContent = '🖨️ 印刷プレビュー / PDF保存';
    printBtn.disabled = true;

    var csvExportBtn = document.createElement('button');
    csvExportBtn.type = 'button';
    csvExportBtn.className = 'odp-btn odp-btn-primary';
    csvExportBtn.textContent = '選択窓口をCSVダウンロード（Excel用）';
    csvExportBtn.disabled = true;

    footer.appendChild(cancelBtn);
    if (ENABLE_INVOICE_PRINT_UI) {
      footer.appendChild(printBtn);
    } else {
      footer.appendChild(csvExportBtn);
    }
    dialog.appendChild(footer);
    overlay.appendChild(dialog);

    function persistPrefs() {
      savePrefs({
        collectionDate: collectInput.value.trim(),
        hideZeroCounters: !!state.hideZeroCounters
      });
    }

    function getSelectedCounterCodes() {
      var codes = [];
      for (var ci = 0; ci < COUNTER_MASTER.length; ci++) {
        var c = COUNTER_MASTER[ci].code;
        if (state.selectedCounters[c]) codes.push(c);
      }
      return codes;
    }

    function persistCurrentCache() {
      if (!state.loaded || state.cancelled) return;
      var meta = state.cacheMeta || {
        fetchedAt: new Date().toISOString(),
        isClosedMonth: isMonthClosed(state.year, state.month)
      };
      state.cacheMeta = meta;
      saveMonthCache(state.year, state.month, {
        fetchedAt: meta.fetchedAt,
        isClosedMonth: meta.isClosedMonth,
        items: state.items,
        selectedCodes: getSelectedCounterCodes()
      });
    }

    function updateCacheBadge(year, month, meta) {
      if (!meta || !meta.fetchedAt) {
        cacheBadge.style.display = 'none';
        cacheBadge.textContent = '';
        cacheBadge.className = 'odp-cache-badge';
        fetchBtn.textContent = 'データ取得';
        return;
      }
      var timeStr = formatCacheTimestamp(meta.fetchedAt);
      var isUnclosed = !isMonthClosed(year, month) || !meta.isClosedMonth;
      if (isUnclosed) {
        cacheBadge.className = 'odp-cache-badge odp-cache-badge-warn';
        cacheBadge.textContent = '⚠ 未満了月のキャッシュです（取得: ' + timeStr + '）。月末確定後に再取得してください';
      } else {
        cacheBadge.className = 'odp-cache-badge odp-cache-badge-info';
        cacheBadge.textContent = 'キャッシュ表示中（取得: ' + timeStr + '）';
      }
      cacheBadge.style.display = 'inline-block';
      fetchBtn.textContent = '最新データを再取得';
    }

    function restoreFromCache(year, month) {
      state.year = year;
      state.month = month;
      state.machinoriChecked = {};
      progressWrap.style.display = 'none';
      progressBar.style.width = '0%';
      touristMsg.textContent = '';

      var cached = loadMonthCache(year, month);
      if (!cached) {
        state.items = [];
        state.loaded = false;
        state.cacheMeta = null;
        for (var ci = 0; ci < COUNTER_MASTER.length; ci++) {
          state.selectedCounters[COUNTER_MASTER[ci].code] = ENABLE_INVOICE_PRINT_UI ? true : !COUNTER_MASTER[ci].isOther;
        }
        workspace.style.display = 'none';
        printBtn.disabled = true;
        csvExportBtn.disabled = true;
        statusEl.style.color = '#334155';
        statusEl.textContent = defaultPromptText;
        updateCacheBadge(year, month, null);
        return false;
      }

      state.items = cached.items;
      state.loaded = true;
      state.cacheMeta = {
        fetchedAt: cached.fetchedAt,
        isClosedMonth: cached.isClosedMonth
      };

      if (Array.isArray(cached.selectedCodes)) {
        var selMap = {};
        for (var si = 0; si < cached.selectedCodes.length; si++) {
          selMap[cached.selectedCodes[si]] = true;
        }
        for (var cj = 0; cj < COUNTER_MASTER.length; cj++) {
          var code = COUNTER_MASTER[cj].code;
          state.selectedCounters[code] = !!selMap[code];
        }
      } else {
        var initSummary = computeSummary(state.items, null);
        for (var g = 0; g < initSummary.groups.length; g++) {
          var grp = initSummary.groups[g];
          state.selectedCounters[grp.code] = grp.count > 0 && (ENABLE_INVOICE_PRINT_UI || !grp.isOther);
        }
      }

      var isUnclosed = !isMonthClosed(year, month) || !cached.isClosedMonth;
      updateCacheBadge(year, month, state.cacheMeta);
      statusEl.style.color = isUnclosed ? '#b45309' : '#15803d';
      statusEl.textContent = 'キャッシュから復元しました: ' + state.items.length + ' 件';
      workspace.style.display = 'block';
      renderWorkspace();
      return true;
    }

    function createCell(tag, text, className) {
      var el = document.createElement(tag);
      el.textContent = text;
      if (className) el.className = className;
      return el;
    }

    function renderWorkspace() {
      var summary = computeSummary(state.items, state.selectedCounters);
      var t = summary.totals;

      // 1. KPI サマリ
      if (ENABLE_INVOICE_PRINT_UI) {
        clearChildren(summaryGrid);
        var kpis = [
          { label: '選択窓口 / 合計件数', val: t.selectedCounterCount + '窓口 / ' + formatMoney(t.count) + '件' },
          { label: '窓口預り金合計', val: '￥' + formatMoney(t.depositTotal) },
          { label: 'インセンティブ合計', val: '￥' + formatMoney(t.incentive) },
          { label: '事務局受取金合計', val: '￥' + formatMoney(t.officeTotal) },
          { label: '振込内訳', val: formatMoney(t.transfer.count) + '件 / ￥' + formatMoney(t.transfer.officeTotal) },
          { label: '現金（集金）内訳', val: formatMoney(t.cash.count) + '件 / ￥' + formatMoney(t.cash.officeTotal) }
        ];
        for (var k = 0; k < kpis.length; k++) {
          var card = document.createElement('div');
          card.className = 'odp-kpi';
          var kl = document.createElement('div');
          kl.className = 'odp-kpi-label';
          kl.textContent = kpis[k].label;
          var kv = document.createElement('div');
          kv.className = 'odp-kpi-val';
          kv.textContent = kpis[k].val;
          card.appendChild(kl);
          card.appendChild(kv);
          summaryGrid.appendChild(card);
        }
      }

      // 2. 窓口一覧テーブル
      clearChildren(counterTableWrap);
      var cTable = document.createElement('table');
      cTable.className = 'odp-table';
      var cThead = document.createElement('thead');
      var cHeadTr = document.createElement('tr');
      var counterHeaders = ENABLE_INVOICE_PRINT_UI
        ? ['出力', '番号', '施設名', '区分', '件数', '窓口預り金', 'インセンティブ', '事務局受取金']
        : ['出力', '番号', '施設名', '件数', '個別CSV'];
      counterHeaders.forEach(function (h) {
        cHeadTr.appendChild(createCell('th', h));
      });
      cThead.appendChild(cHeadTr);
      cTable.appendChild(cThead);

      var cTbody = document.createElement('tbody');
      for (var gIdx = 0; gIdx < summary.groups.length; gIdx++) {
        var grp = summary.groups[gIdx];
        if (state.hideZeroCounters && grp.count === 0) continue;

        var tr = document.createElement('tr');
        var tdCb = document.createElement('td');
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!state.selectedCounters[grp.code];
        (function (code) {
          cb.addEventListener('change', function (e) {
            var target = (e && e.currentTarget) ? e.currentTarget : this;
            state.selectedCounters[code] = !!(target && target.checked);
            persistCurrentCache();
            renderWorkspace();
          });
        })(grp.code);
        tdCb.appendChild(cb);
        tr.appendChild(tdCb);

        tr.appendChild(createCell('td', grp.code));
        tr.appendChild(createCell('td', grp.name));

        if (ENABLE_INVOICE_PRINT_UI) {
          var tdPay = document.createElement('td');
          var badge = document.createElement('span');
          badge.className = 'odp-badge ' + (grp.payType === 'transfer' ? 'odp-badge-transfer' : 'odp-badge-cash');
          badge.textContent = grp.payType === 'transfer' ? '振込' : '現金';
          tdPay.appendChild(badge);
          tr.appendChild(tdPay);

          tr.appendChild(createCell('td', formatMoney(grp.count) + '件', 'num'));
          tr.appendChild(createCell('td', '￥' + formatMoney(grp.depositTotal), 'num'));
          tr.appendChild(createCell('td', '￥' + formatMoney(grp.incentive), 'num'));
          tr.appendChild(createCell('td', '￥' + formatMoney(grp.officeTotal), 'num'));
        } else {
          tr.appendChild(createCell('td', formatMoney(grp.count) + '件', 'num'));

          var tdCsv = document.createElement('td');
          var rowCsvBtn = document.createElement('button');
          rowCsvBtn.type = 'button';
          rowCsvBtn.className = 'odp-btn';
          rowCsvBtn.textContent = 'CSVダウンロード';
          rowCsvBtn.disabled = grp.count === 0;
          (function (singleGrp) {
            rowCsvBtn.addEventListener('click', function () {
              var singleSel = {};
              singleSel[singleGrp.code] = true;
              var singleSummary = computeSummary(state.items, singleSel);
              var csv = buildCsvContent(singleSummary, singleSel);
              var fname = '1日パス窓口利用明細_' + state.year + '年' + pad2(state.month) + '月_' + sanitizeFilenamePart(singleGrp.name) + '.csv';
              downloadCsv(fname, csv);
            });
          })(grp);
          tdCsv.appendChild(rowCsvBtn);
          tr.appendChild(tdCsv);
        }
        cTbody.appendChild(tr);
      }
      cTable.appendChild(cTbody);
      counterTableWrap.appendChild(cTable);

      // 3. 新日本ツーリスト振分テーブル（originalCounterCode === '001'）
      if (ENABLE_INVOICE_PRINT_UI) {
        var machinoriItems = state.items.filter(function (it) { return it.originalCounterCode === '001'; });
        touristSection.style.display = machinoriItems.length > 0 ? 'block' : 'none';
        clearChildren(touristTableWrap);
        if (machinoriItems.length > 0) {
          var mTable = document.createElement('table');
          mTable.className = 'odp-table';
          var mThead = document.createElement('thead');
          var mHeadTr = document.createElement('tr');
          ['選択', '振分先', '利用日', 'ユーザーID：No', '連番', '単価'].forEach(function (h) {
            mHeadTr.appendChild(createCell('th', h));
          });
          mThead.appendChild(mHeadTr);
          mTable.appendChild(mThead);

          var mTbody = document.createElement('tbody');
          for (var mi = 0; mi < machinoriItems.length; mi++) {
            var mItem = machinoriItems[mi];
            var mTr = document.createElement('tr');
            var mTdCb = document.createElement('td');
            var mCb = document.createElement('input');
            mCb.type = 'checkbox';
            mCb.checked = !!state.machinoriChecked[mItem.userUniqueCode];
            (function (code) {
              mCb.addEventListener('change', function (e) {
                var target = (e && e.currentTarget) ? e.currentTarget : this;
                state.machinoriChecked[code] = !!(target && target.checked);
              });
            })(mItem.userUniqueCode);
            mTdCb.appendChild(mCb);
            mTr.appendChild(mTdCb);

            var mTdDest = document.createElement('td');
            var dBadge = document.createElement('span');
            var isTourist = mItem.counterCode === '012';
            dBadge.className = 'odp-badge ' + (isTourist ? 'odp-badge-tourist' : 'odp-badge-cash');
            dBadge.textContent = isTourist ? '新日本ツーリスト' : 'まちのり事務局';
            mTdDest.appendChild(dBadge);
            mTr.appendChild(mTdDest);

            mTr.appendChild(createCell('td', mItem.purchaseDate));
            mTr.appendChild(createCell('td', mItem.surname));
            mTr.appendChild(createCell('td', mItem.serialNumber != null ? String(mItem.serialNumber) : '-', 'num'));
            mTr.appendChild(createCell('td', '￥' + formatMoney(mItem.unitPrice), 'num'));
            mTbody.appendChild(mTr);
          }
          mTable.appendChild(mTbody);
          touristTableWrap.appendChild(mTable);
        }

        // 4. クルーズターミナル単価切替テーブル
        var cruiseItems = state.items.filter(function (it) { return it.counterCode === '009'; });
        cruiseSection.style.display = cruiseItems.length > 0 ? 'block' : 'none';
        clearChildren(cruiseTableWrap);
        if (cruiseItems.length > 0) {
          var crTable = document.createElement('table');
          crTable.className = 'odp-table';
          var crThead = document.createElement('thead');
          var crHeadTr = document.createElement('tr');
          ['利用日', 'ユーザーID：No', '現在単価', '切替操作'].forEach(function (h) {
            crHeadTr.appendChild(createCell('th', h));
          });
          crThead.appendChild(crHeadTr);
          crTable.appendChild(crThead);

          var crTbody = document.createElement('tbody');
          for (var ci = 0; ci < cruiseItems.length; ci++) {
            var crItem = cruiseItems[ci];
            var crTr = document.createElement('tr');
            crTr.appendChild(createCell('td', crItem.purchaseDate));
            crTr.appendChild(createCell('td', crItem.surname));
            crTr.appendChild(createCell('td', '￥' + formatMoney(crItem.unitPrice), 'num'));

            var crTdBtn = document.createElement('td');
            var toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'odp-btn';
            toggleBtn.textContent = crItem.unitPrice === CRUISE_SPECIAL_PRICE ? '1,650円に戻す' : '1,000円に切替';
            (function (code) {
              toggleBtn.addEventListener('click', function () {
                toggleCruiseItemPrice(state.items, code);
                persistCurrentCache();
                renderWorkspace();
              });
            })(crItem.userUniqueCode);
            crTdBtn.appendChild(toggleBtn);
            crTr.appendChild(crTdBtn);
            crTbody.appendChild(crTr);
          }
          crTable.appendChild(crTbody);
          cruiseTableWrap.appendChild(crTable);
        }
      }

      // 5. 窓口照会失敗（保留）テーブル
      var failedItems = summary.failedItems || [];
      failedSection.style.display = failedItems.length > 0 ? 'block' : 'none';
      clearChildren(failedTableWrap);
      if (failedItems.length > 0) {
        var fTable = document.createElement('table');
        fTable.className = 'odp-table';
        var fThead = document.createElement('thead');
        var fHeadTr = document.createElement('tr');
        ['状態', '利用日', 'ユーザーコード', '乗車回数'].forEach(function (h) {
          fHeadTr.appendChild(createCell('th', h));
        });
        fThead.appendChild(fHeadTr);
        fTable.appendChild(fThead);

        var fTbody = document.createElement('tbody');
        for (var fi = 0; fi < failedItems.length; fi++) {
          var fItem = failedItems[fi];
          var fTr = document.createElement('tr');
          fTr.appendChild(createCell('td', '窓口照会失敗（保留）'));
          fTr.appendChild(createCell('td', fItem.purchaseDate));
          fTr.appendChild(createCell('td', fItem.userUniqueCode));
          fTr.appendChild(createCell('td', formatMoney(fItem.rideCount) + '回', 'num'));
          fTbody.appendChild(fTr);
        }
        fTable.appendChild(fTbody);
        failedTableWrap.appendChild(fTable);
      }

      var hasSelected = summary.groups.some(function (g) {
        return g.selected && (!state.hideZeroCounters || g.count > 0);
      });
      printBtn.disabled = !state.loaded || !hasSelected;
      csvExportBtn.disabled = !state.loaded || !hasSelected;
    }

    btnSelectAll.addEventListener('click', function () {
      var summary = computeSummary(state.items, state.selectedCounters);
      for (var i = 0; i < summary.groups.length; i++) {
        var g = summary.groups[i];
        if (!state.hideZeroCounters || g.count > 0) {
          state.selectedCounters[g.code] = true;
        }
      }
      persistCurrentCache();
      renderWorkspace();
    });

    btnDeselectAll.addEventListener('click', function () {
      for (var i = 0; i < COUNTER_MASTER.length; i++) {
        state.selectedCounters[COUNTER_MASTER[i].code] = false;
      }
      persistCurrentCache();
      renderWorkspace();
    });

    hideZeroCb.addEventListener('change', function () {
      state.hideZeroCounters = hideZeroCb.checked;
      persistPrefs();
      renderWorkspace();
    });

    collectInput.addEventListener('input', persistPrefs);
    collectInput.addEventListener('change', persistPrefs);

    function onPeriodSelectChange() {
      var yVal = parseInt(selectYear.value, 10);
      var mVal = parseInt(selectMonth.value, 10);
      restoreFromCache(yVal, mVal);
    }
    selectYear.addEventListener('change', onPeriodSelectChange);
    selectMonth.addEventListener('change', onPeriodSelectChange);

    btnSelectRange.addEventListener('click', function () {
      var parsed = parseSerialSpec(serialInput.value);
      if (parsed.invalidTokens.length > 0) {
        touristMsg.style.color = '#b91c1c';
        touristMsg.textContent = '書式エラー: ' + parsed.invalidTokens.join(', ');
        return;
      }
      var matched = 0;
      for (var i = 0; i < state.items.length; i++) {
        var it = state.items[i];
        if (it.originalCounterCode !== '001') continue;
        if (serialMatchesRanges(it.serialNumber, parsed.ranges)) {
          state.machinoriChecked[it.userUniqueCode] = true;
          matched++;
        }
      }
      touristMsg.style.color = '#0f766e';
      touristMsg.textContent = matched + '件を選択しました。';
      renderWorkspace();
    });

    btnAssignTourist.addEventListener('click', function () {
      var changed = assignItemsToTourist(state.items, state.machinoriChecked);
      if (changed > 0) {
        state.selectedCounters['012'] = true;
      }
      touristMsg.style.color = '#0f766e';
      touristMsg.textContent = changed + '件を新日本ツーリストへ振分しました。';
      persistCurrentCache();
      renderWorkspace();
    });

    btnRevertOffice.addEventListener('click', function () {
      var changed = revertItemsToOffice(state.items, state.machinoriChecked);
      touristMsg.style.color = '#334155';
      touristMsg.textContent = changed + '件をまちのり事務局へ戻しました。';
      persistCurrentCache();
      renderWorkspace();
    });

    fetchBtn.addEventListener('click', function () {
      if (!isKanazawaAreaSelected()) {
        statusEl.style.color = '#b91c1c';
        statusEl.textContent = '金沢エリア単独選択時のみデータ取得できます。エリア選択を確認してください。';
        return;
      }

      var yVal = parseInt(selectYear.value, 10);
      var mVal = parseInt(selectMonth.value, 10);
      state.year = yVal;
      state.month = mVal;
      state.loaded = false;
      state.items = [];
      state.machinoriChecked = {};
      workspace.style.display = 'none';
      printBtn.disabled = true;
      csvExportBtn.disabled = true;

      fetchBtn.disabled = true;
      selectYear.disabled = true;
      selectMonth.disabled = true;
      progressWrap.style.display = 'block';
      progressBar.style.width = '5%';
      statusEl.style.color = '#0b5cab';
      statusEl.textContent = yVal + '年' + mVal + '月の利用履歴ジョブ（3分割）を取得中…';

      if (session.abortController && typeof session.abortController.abort === 'function') {
        try { session.abortController.abort(); } catch (e) {}
      }
      session.abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var fetchSignal = session.abortController ? session.abortController.signal : null;

      var isCancelled = function () { return state.cancelled || myGen !== activeSessionGen; };
      var registerTimer = function (id) {
        if (session && Array.isArray(session.timers)) session.timers.push(id);
      };
      var unregisterTimer = function (id) {
        if (!session || !Array.isArray(session.timers)) return;
        var idx = session.timers.indexOf(id);
        if (idx !== -1) session.timers.splice(idx, 1);
      };

      fetchAllUsageHistoriesForMonth(yVal, mVal, {
        isCancelled: isCancelled,
        signal: fetchSignal,
        registerTimer: registerTimer,
        unregisterTimer: unregisterTimer,
        onPeriodComplete: function (doneCount, totalCount, label) {
          if (isCancelled()) return;
          var pct = Math.round((doneCount / totalCount) * 35);
          progressBar.style.width = pct + '%';
          statusEl.textContent = '利用履歴ジョブ取得中 (' + doneCount + ' / ' + totalCount + ' 期間完了: ' + label + ')…';
        }
      })
        .then(function (rawRecords) {
          if (isCancelled()) return null;
          var aggregated = aggregateCardPassRecords(rawRecords, yVal, mVal);
          if (aggregated.length === 0) {
            throw new Error(yVal + '年' + mVal + '月の窓口販売パスユーザ利用履歴が見つかりませんでした。');
          }

          var codes = aggregated.map(function (a) { return a.userUniqueCode; });
          progressBar.style.width = '38%';
          statusEl.textContent = '取得中: 0 / ' + codes.length + ' 件';

          return fetchCardPassSurnames(codes, {
            isCancelled: isCancelled,
            signal: fetchSignal,
            onProgress: function (done, total) {
              if (isCancelled()) return;
              var pct = 38 + Math.round((done / total) * 62);
              progressBar.style.width = pct + '%';
              statusEl.textContent = '取得中: ' + done + ' / ' + total + ' 件';
            }
          }).then(function (res) {
            return {
              aggregated: aggregated,
              surnameMap: res.surnameMap,
              failedMap: res.failedMap || {},
              failedCount: res.failedCount
            };
          });
        })
        .then(function (bundle) {
          if (!bundle || isCancelled()) return;
          state.items = buildPassItems(bundle.aggregated, bundle.surnameMap, bundle.failedMap);
          state.loaded = true;
          state.cacheMeta = {
            fetchedAt: new Date().toISOString(),
            isClosedMonth: isMonthClosed(yVal, mVal)
          };

          var initialSummary = computeSummary(state.items, null);
          for (var g = 0; g < initialSummary.groups.length; g++) {
            var grp = initialSummary.groups[g];
            state.selectedCounters[grp.code] = grp.count > 0 && (ENABLE_INVOICE_PRINT_UI || !grp.isOther);
          }

          persistCurrentCache();
          updateCacheBadge(yVal, mVal, state.cacheMeta);

          progressBar.style.width = '100%';
          if (bundle.failedCount > 0) {
            statusEl.style.color = '#b45309';
            statusEl.textContent = '取得完了（警告）: 全 ' + state.items.length + ' 件のうち窓口照会失敗 ' +
              bundle.failedCount + ' 件は自動集計・発行対象から除外し「窓口照会失敗（保留）」に分離表示しています。';
          } else {
            statusEl.style.color = '#15803d';
            statusEl.textContent = '取得完了: ' + state.items.length + ' 件';
          }
          workspace.style.display = 'block';
          fetchBtn.disabled = false;
          selectYear.disabled = false;
          selectMonth.disabled = false;
          renderWorkspace();
        })
        .catch(function (err) {
          if (isCancelled() || (err && err.name === 'AbortError')) return;
          fetchBtn.disabled = false;
          selectYear.disabled = false;
          selectMonth.disabled = false;
          var safeMsg = toSafeErrorSummary(err);
          statusEl.style.color = '#b91c1c';
          statusEl.textContent = 'エラー: ' + safeMsg;
          log('データ取得エラー: ' + safeMsg, true);
        });
    });

    csvExportBtn.addEventListener('click', function () {
      var effectiveSelected = {};
      var tempSummary = computeSummary(state.items, state.selectedCounters);
      for (var i = 0; i < tempSummary.groups.length; i++) {
        var g = tempSummary.groups[i];
        effectiveSelected[g.code] = !!state.selectedCounters[g.code] && (!state.hideZeroCounters || g.count > 0);
      }
      var finalSummary = computeSummary(state.items, effectiveSelected);
      var csv = buildCsvContent(finalSummary, effectiveSelected);
      var fname = '1日パス窓口利用明細_' + state.year + '年' + pad2(state.month) + '月.csv';
      downloadCsv(fname, csv);
    });

    printBtn.addEventListener('click', function () {
      var effectiveSelected = {};
      var tempSummary = computeSummary(state.items, state.selectedCounters);
      for (var i = 0; i < tempSummary.groups.length; i++) {
        var g = tempSummary.groups[i];
        effectiveSelected[g.code] = !!state.selectedCounters[g.code] && (!state.hideZeroCounters || g.count > 0);
      }
      var finalSummary = computeSummary(state.items, effectiveSelected);

      var fullHtml = buildPrintViewHtml({
        year: state.year,
        month: state.month,
        issueDate: issueInput.value.trim() || formatWarekiDate(new Date()),
        collectionDate: collectInput.value.trim(),
        summary: finalSummary,
        assets: D.invoiceAssets || {}
      });

      var previewWin = null;
      try {
        previewWin = window.open('about:blank', '_blank');
      } catch (e) {
        log('プレビューウィンドウ起動エラー: ' + e, true);
      }

      if (previewWin && !previewWin.closed && previewWin.document) {
        previewWin.document.open();
        previewWin.document.write(fullHtml);
        previewWin.document.close();
        bindPreviewWindowEvents(previewWin);
      } else {
        statusEl.style.color = '#b45309';
        statusEl.textContent = 'ポップアップがブロックされました。ブラウザ設定でポップアップを許可してから再度お試しください。';
      }
    });

    restoreFromCache(defYear, defMonth);

    runSafeDom('oneDayPassInvoices.showModal', function () {
      document.body.appendChild(overlay);
    });
  }

  function findButtonTarget() {
    if (typeof document === 'undefined') return null;
    return document.querySelector('.operation-buttons, .el-form, .action-area');
  }

  function mountButton() {
    if (typeof document === 'undefined' || !document.body) return;

    if (!isKanazawaAreaSelected() || !isEligiblePage()) {
      closeModal();
      var oldBtn = document.querySelector('[' + BUTTON_ATTR + ']');
      if (oldBtn && oldBtn.parentNode) {
        runSafeDom('oneDayPassInvoices.removeButton', function () {
          oldBtn.parentNode.removeChild(oldBtn); // dbsext:own-ui
        });
      }
      return;
    }

    var targetContainer = findButtonTarget();
    var existingBtn = document.querySelector('[' + BUTTON_ATTR + ']');

    if (existingBtn) {
      if (targetContainer) {
        if (existingBtn.parentNode !== targetContainer) {
          runSafeDom('oneDayPassInvoices.repositionButton', function () {
            if (targetContainer.firstChild) {
              targetContainer.insertBefore(existingBtn, targetContainer.firstChild);
            } else {
              targetContainer.appendChild(existingBtn);
            }
          });
        }
      } else if (existingBtn.parentNode === document.body) {
        runSafeDom('oneDayPassInvoices.cleanupButton', function () {
          existingBtn.parentNode.removeChild(existingBtn); // dbsext:own-ui
        });
      }
      return;
    }

    if (!targetContainer) return;

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute(BUTTON_ATTR, '1');
    btn.textContent = ENABLE_INVOICE_PRINT_UI ? '🎫 1日パス提携窓口 明細書発行' : '1日パス窓口明細データ抽出';
    btn.style.margin = '8px 12px 8px 0';
    btn.style.padding = '8px 16px';
    btn.style.backgroundColor = '#0f766e';
    btn.style.color = '#ffffff';
    btn.style.border = 'none';
    btn.style.borderRadius = '4px';
    btn.style.fontSize = '14px';
    btn.style.fontWeight = 'bold';
    btn.style.cursor = 'pointer';
    btn.style.boxShadow = '0 2px 4px rgba(0,0,0,0.15)';
    btn.style.transition = 'background-color 0.2s';

    btn.addEventListener('mouseenter', function () {
      btn.style.backgroundColor = '#115e59';
    });
    btn.addEventListener('mouseleave', function () {
      btn.style.backgroundColor = '#0f766e';
    });
    btn.addEventListener('click', function () {
      showInvoiceModal();
    });

    runSafeDom('oneDayPassInvoices.mountButton', function () {
      if (targetContainer.firstChild) {
        targetContainer.insertBefore(btn, targetContainer.firstChild);
      } else {
        targetContainer.appendChild(btn);
      }
    });
  }

  D.oneDayPassInvoices = {
    refresh: function () {
      mountButton();
    },
    cleanup: closeModal,
    _KANAZAWA_AREA_ID: KANAZAWA_AREA_ID,
    _CACHE_KEY_PREFIX: CACHE_KEY_PREFIX,
    _PREFS_KEY: PREFS_KEY,
    _ENABLE_INVOICE_PRINT_UI: ENABLE_INVOICE_PRINT_UI,
    _USAGE_HISTORY_ENDPOINT: USAGE_HISTORY_ENDPOINT,
    _COUNTER_MASTER: COUNTER_MASTER,
    _BUTTON_ATTR: BUTTON_ATTR,
    _MODAL_ATTR: MODAL_ATTR,
    _isKanazawaAreaSelected: isKanazawaAreaSelected,
    _isEligiblePage: isEligiblePage,
    _findButtonTarget: findButtonTarget,
    _mountButton: mountButton,
    _normalizeSurname: normalizeSurname,
    _classifyCounter: classifyCounter,
    _extractSerialNumber: extractSerialNumber,
    _parseSerialSpec: parseSerialSpec,
    _serialMatchesRanges: serialMatchesRanges,
    _splitMonthIntoPeriods: splitMonthIntoPeriods,
    _calcIncludedTax: calcIncludedTax,
    _formatWarekiDate: formatWarekiDate,
    _formatPurchaseDate: formatPurchaseDate,
    _aggregateCardPassRecords: aggregateCardPassRecords,
    _buildPassItems: buildPassItems,
    _assignItemsToTourist: assignItemsToTourist,
    _revertItemsToOffice: revertItemsToOffice,
    _toggleCruiseItemPrice: toggleCruiseItemPrice,
    _computeSummary: computeSummary,
    _buildCsvContent: buildCsvContent,
    _fetchUsageHistoryJob: fetchUsageHistoryJob,
    _fetchAllUsageHistoriesForMonth: fetchAllUsageHistoriesForMonth,
    _fetchCardPassSurnames: fetchCardPassSurnames,
    _buildPrintViewHtml: buildPrintViewHtml,
    _bindPreviewWindowEvents: bindPreviewWindowEvents,
    _showInvoiceModal: showInvoiceModal,
    _closeModal: closeModal,
    _isMonthClosed: isMonthClosed,
    _loadMonthCache: loadMonthCache,
    _saveMonthCache: saveMonthCache,
    _loadPrefs: loadPrefs,
    _savePrefs: savePrefs,
    _toSafeErrorSummary: toSafeErrorSummary
  };

  if (D.core && typeof D.core.onContentChange === 'function') {
    D.core.onContentChange(function () {
      if (D.oneDayPassInvoices && typeof D.oneDayPassInvoices.refresh === 'function') {
        D.oneDayPassInvoices.refresh();
      }
    });
  }
  if (typeof document !== 'undefined' && document.body) {
    D.oneDayPassInvoices.refresh();
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT UI微調整モジュール
 *
 * - 戻るボタン: 隠さず、「1個前の画面へ戻る」挙動に差し替える
 * - 折りたたみセクション: 操作系は既定で閉じる（表示条件・検索条件等は開いたまま）
 * - ページサイズ: 車両情報 `/vehicles` で最大（1000）を自動選択する
 * - ユーザ識別番号リンク化 & 会員区分・ユーザーID表示 (/vehicles)
 * - ポート選択ドロップダウン並び替え (/vehicle-states)
 *
 * 契約（docs/06-module-contract.md §6）の遵守:
 *   setInterval を使わない / ポータルの既存DOMを削除・移動しない /
 *   更新系リクエストを発行しない
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  // ---------------------------------------------------------------------------
  // 画面の判定
  // ---------------------------------------------------------------------------

  /** 車両情報か */
  function isVehiclesPage() {
    return /^\/vehicles(\/|$)/.test(location.pathname);
  }

  /** ユーザ情報か（ここだけは検索前に表示条件を使うため開いておく） */
  function isUsersPage() {
    return /^\/users(\/|$)/.test(location.pathname);
  }

  function log(message, isError) {
    if (D.core && typeof D.core.log === 'function') D.core.log(message, isError);
  }

  // ---------------------------------------------------------------------------
  // 1. 戻るボタン — 非表示にする（W1-3）
  //
  // 決裁: 「1つ前の画面へ戻る」差し替えは、別タブで開く機能で間接的に
  // 対応済みのため削除でよい。戻るボタンは全画面から消す。
  //
  // テキストが「戻る」のボタンに属性を付け、CSSで非表示にする
  // ---------------------------------------------------------------------------

  /**
   * ポータル本体SSRによる 403 Forbidden クラッシュの自動リカバリ
   *
   * 11月改修後、ユーザー詳細画面（/users/...）や利用明細画面（/users/.../histories）を
   * 別タブ（target="_blank" / 直接GET）で開いた場合、Nuxt SSRのセッション伝播不具合により
   * サーバー側で 403 Forbidden エラー画面が返却される。
   * しかしクライアント側にはNuxt環境およびVueRouterが存在しブラウザセッションCookieも
   * 保持されているため、VueRouterで同一URL（生コロンURL）へreplaceすることで、
   * クライアントサイドAPI通信が走り正常画面へ即座にリカバリできる。
   */
  function isSsrForbiddenDom() {
    if (typeof document === 'undefined' || !document.body) return false;
    var text = (document.body.innerText || document.body.textContent || '');
    return /\(\s*403\s*\)/.test(text) || text.indexOf('予期しない操作が実行されました') !== -1;
  }

  function dispatchPopstateEvent(win, stateObj) {
    if (!win || typeof win.dispatchEvent !== 'function') return;
    var ev = null;
    if (typeof PopStateEvent === 'function') {
      try { ev = new PopStateEvent('popstate', { state: stateObj }); } catch (e) {}
    }
    if (!ev && typeof win.PopStateEvent === 'function') {
      try { ev = new win.PopStateEvent('popstate', { state: stateObj }); } catch (e) {}
    }
    if (!ev && typeof document !== 'undefined' && typeof document.createEvent === 'function') {
      try {
        ev = document.createEvent('Event');
        ev.initEvent('popstate', false, false);
        ev.state = stateObj;
      } catch (e) {}
    }
    if (ev) {
      try { win.dispatchEvent(ev); } catch (e) {}
    }
  }

  var SSR_MASK_ID = 'dbsext-ssr-recovery-mask';

  function showSsrRecoveryMask() {
    if (typeof document === 'undefined') return;
    if (document.getElementById(SSR_MASK_ID)) return;

    var parent = document.body || document.documentElement;
    if (!parent) return;

    var mask = document.createElement('div');
    mask.id = SSR_MASK_ID;
    mask.setAttribute('id', SSR_MASK_ID);
    mask.setAttribute('data-dbsext-ssr-mask', '1');
    mask.style.cssText = [
      'position: fixed !important;',
      'top: 0 !important; left: 0 !important; right: 0 !important; bottom: 0 !important;',
      'width: 100vw !important; height: 100vh !important;',
      'background: #ffffff !important;',
      'z-index: 2147483647 !important;',
      'display: flex !important; flex-direction: column !important;',
      'align-items: center !important; justify-content: center !important;',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;',
      'color: #606266 !important;',
      'pointer-events: all !important;'
    ].join(' ');

    mask.innerHTML = [
      '<div style="display:inline-block;width:38px;height:38px;border:3px solid #e4e7ed;border-top-color:#ca0029;border-radius:50%;animation:dbsext-spin 0.8s linear infinite;"></div>',
      '<div style="margin-top:14px;font-size:14px;font-weight:500;letter-spacing:0.5px;color:#303133;">読み込み中...</div>',
      '<style nonce="">@keyframes dbsext-spin { to { transform: rotate(360deg); } }</style>'
    ].join('');

    parent.appendChild(mask);
  }

  function hideSsrRecoveryMask() {
    if (typeof document === 'undefined') return;
    var mask = document.getElementById(SSR_MASK_ID);
    if (mask && mask.parentNode) {
      mask.style.transition = 'opacity 0.2s ease';
      mask.style.opacity = '0';
      if (typeof setTimeout === 'function') {
        setTimeout(function () {
          if (mask && mask.parentNode) mask.parentNode.removeChild(mask); // dbsext:own-ui
        }, 200);
      } else {
        if (mask.parentNode) mask.parentNode.removeChild(mask); // dbsext:own-ui
      }
    }
  }

  function recoverSsrForbiddenError() {
    if (typeof document === 'undefined' || typeof location === 'undefined') return;

    var path = location.pathname || '';
    if (!/^\/((corporate-)?users|corporate-clients)(\/|$)/.test(path)) return;

    var targetWindow = typeof window !== 'undefined' ? window : global;
    if (targetWindow._dbsext403Recovered) return;

    if (!isSsrForbiddenDom()) return;

    // 403画面をユーザーに見せないよう即座に全画面ローディングマスクを被せる
    showSsrRecoveryMask();

    targetWindow._dbsext403Recovered = true;

    var rawPath = decodeURIComponent(path);
    var search = location.search || '';
    var hash = location.hash || '';
    var targetUrl = rawPath + search + hash;
    var bouncePrefix = '/users';
    if (/^\/corporate-users(\/|$)/.test(rawPath)) {
      bouncePrefix = (rawPath === '/corporate-users' || rawPath === '/corporate-users/')
        ? '/users'
        : '/corporate-users';
    } else if (/^\/corporate-clients(\/|$)/.test(rawPath)) {
      bouncePrefix = (rawPath === '/corporate-clients' || rawPath === '/corporate-clients/')
        ? '/users'
        : '/corporate-clients';
    } else {
      bouncePrefix = (rawPath === '/users' || rawPath === '/users/')
        ? '/vehicles'
        : '/users';
    }
    var bounceUrl = bouncePrefix + search;

    var triggerOnce = function () {
      if (!isSsrForbiddenDom()) {
        hideSsrRecoveryMask();
        return;
      }

      // 1. MAIN ワールド実行時（ブックマークレット等）で useNuxtApp が直接使える場合は併用
      var nuxt = (typeof useNuxtApp === 'function' ? useNuxtApp() : null) ||
                 (targetWindow.useNuxtApp ? targetWindow.useNuxtApp() : null);
      if (nuxt && nuxt.$router && typeof nuxt.$router.replace === 'function') {
        try {
          nuxt.$router.replace(targetUrl).catch(function () {});
        } catch (e) {}
      }

      // 2. USER_SCRIPT / ISOLATED ワールドから MAIN ワールドの VueRouter を駆動する
      //    history.replaceState + popstate バウンス遷移
      var hist = targetWindow.history || (typeof history !== 'undefined' ? history : null);
      if (hist && typeof hist.replaceState === 'function') {
        try {
          var st = hist.state || null;
          hist.replaceState(st, '', bounceUrl);
          dispatchPopstateEvent(targetWindow, st);
          if (typeof setTimeout === 'function') {
            setTimeout(function () {
              try {
                var st2 = hist.state || null;
                hist.replaceState(st2, '', targetUrl);
                dispatchPopstateEvent(targetWindow, st2);
              } catch (e2) {}
            }, 50);
          } else {
            hist.replaceState(st, '', targetUrl);
            dispatchPopstateEvent(targetWindow, st);
          }
        } catch (e) {}
      }
    };

    triggerOnce();

    if (typeof setTimeout === 'function') {
      var retryDelays = [180, 450, 900, 1800, 3000];
      for (var i = 0; i < retryDelays.length; i++) {
        (function (delay) {
          setTimeout(function () {
            triggerOnce();
          }, delay);
        })(retryDelays[i]);
      }

      // 画面復旧確認タイマー: 最大6秒保険でマスクを安全に解除
      setTimeout(function () {
        hideSsrRecoveryMask();
      }, 6000);
    }
  }

  /** テキストが「戻る」のボタンに印を付ける */
  function markBackButtons() {
    if (typeof document === 'undefined') return;
    var buttons = document.querySelectorAll('button, a, [role="button"]');
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      if (btn.textContent && btn.textContent.trim() === '戻る') {
        btn.setAttribute('data-dbsext-hidden-back', '1');
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 1b. 一覧のリンクを別タブで開く
  //
  // 現場の要望:
  //   絞り込んだ表から個別の画面へ飛ぶと、戻ったときに絞り込みが消えている。
  //   一覧はそのまま残し、個別画面は別タブで開きたい。
  //
  // **対象は `<a href>` だけに限る。** 表の中には「メンテナンス」「AT管理」「解錠」
  // 「再配置」といった**操作ボタン**が並んでおり、これらを別タブ化するのは危険であるうえ
  // 意味がない。リンク（画面遷移）とボタン（操作）を混同しない。
  //
  // Vue Router の RouterLink は、要素に `target="_blank"` が付いていると
  // 自前のルーティングを行わずブラウザに任せる。したがって属性を足すだけで、
  // クリックを横取りする必要がない（二重に開く事故も起きない）。
  // ---------------------------------------------------------------------------

  var VEHICLE_STATE_PORT_PARAM = 'parking-port-id';
  var VEHICLES_PORT_PARAM = 'parking-port-ids';

  function isValidPortId(id) {
    return typeof id === 'string' && /^PORT:[A-Za-z0-9:_-]{1,256}$/.test(id);
  }

  function setHrefQueryParam(href, key, value) {
    if (!href || href.charAt(0) !== '/') return null;

    var hashIndex = href.indexOf('#');
    var hash = hashIndex === -1 ? '' : href.substring(hashIndex);
    var withoutHash = hashIndex === -1 ? href : href.substring(0, hashIndex);
    var queryIndex = withoutHash.indexOf('?');
    var path = queryIndex === -1 ? withoutHash : withoutHash.substring(0, queryIndex);
    if (!/^\/vehicles\/?$/.test(path)) return null;

    var query = queryIndex === -1 ? '' : withoutHash.substring(queryIndex + 1);
    var parts = query ? query.split('&') : [];
    var next = [];
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      var eq = parts[i].indexOf('=');
      var rawKey = eq === -1 ? parts[i] : parts[i].substring(0, eq);
      var decodedKey;
      try { decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' ')); }
      catch (e) { decodedKey = rawKey; }
      if (decodedKey !== key) next.push(parts[i]);
    }
    if (value !== null && value !== undefined && value !== '') {
      next.push(encodeURIComponent(key) + '=' + encodeURIComponent(value));
    }
    return path + (next.length ? '?' + next.join('&') : '') + hash;
  }

  /**
   * 車両状態一覧のポート条件は `parking-port-id`（単数形）だが、遷移先の
   * 車両情報一覧は `parking-port-ids`（複数形）を読む。ポータルが生成した
   * 状態別リンクへ後者を引き継ぎ、純正検索結果を対象ポートだけに限定する。
   */
  function carryVehicleStatePortToVehicleLinks() {
    if (typeof document === 'undefined' || typeof location === 'undefined') return;
    if (!/^\/vehicle-states\/?$/.test(location.pathname || '')) return;

    var portId = null;
    try { portId = getQueryParam(location.search || '', VEHICLE_STATE_PORT_PARAM); }
    catch (e) { portId = null; }
    if (!isValidPortId(portId)) portId = null;

    var links = document.querySelectorAll('table.el-table__body tbody td a[href]');
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      var href = link.getAttribute('href');
      if (portId) {
        var updated = setHrefQueryParam(href, VEHICLES_PORT_PARAM, portId);
        if (updated === null) continue;
        if (updated !== href) link.setAttribute('href', updated);
        link._dbsextPortFilterInjected = true;
      } else if (link._dbsextPortFilterInjected) {
        var restored = setHrefQueryParam(href, VEHICLES_PORT_PARAM, null);
        if (restored !== null && restored !== href) link.setAttribute('href', restored);
        delete link._dbsextPortFilterInjected;
      }
    }
  }

  function openRowLinksInNewTab() {
    if (typeof document === 'undefined') return;
    if (typeof location !== 'undefined' && /^\/(corporate-)?users\/?$/.test(location.pathname || '')) return;
    var links = document.querySelectorAll('table.el-table__body tbody td a[href]');
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      if (link.hasAttribute('data-dbsext-newtab') || isUserLinkAnchor(link)) continue;
      var href = link.getAttribute('href');
      // 同一オリジンの通常リンクだけ。javascript: や外部リンクは触らない
      if (!href || href.charAt(0) !== '/') continue;
      link.setAttribute('data-dbsext-newtab', '1');
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener');
      link.title = (link.title ? link.title + ' / ' : '') + '別タブで開きます（一覧は残ります）';
    }
  }

  // ---------------------------------------------------------------------------
  // 1c. ユーザ識別番号のリンク化 & 会員区分・ユーザーID列表示
  //
  // 車両情報 `/vehicles` の一覧で、「ユーザ識別番号」セルの直後に
  // 「会員区分」「ユーザーID」列を表示し、確定した summary に応じた
  // 正しいユーザ詳細画面を別タブで開くリンクを生成する。
  // ---------------------------------------------------------------------------

  function isValidUserId(id) {
    if (!id || typeof id !== 'string') return false;
    return /^USER:[A-Za-z0-9:_-]{1,256}$/.test(id);
  }

  function extractUserId(text) {
    if (!text || typeof text !== 'string') return null;
    var trimmed = text.trim();
    return isValidUserId(trimmed) ? trimmed : null;
  }

  function isValidAreaId(id) {
    if (!id || typeof id !== 'string') return false;
    return /^AREA:[A-Za-z0-9:_-]{1,256}$/.test(id);
  }

  function getSelectedAreaId() {
    if (typeof location === 'undefined') return null;
    var search = location.search;
    if (!search && location.href) {
      var qIdx = location.href.indexOf('?');
      if (qIdx !== -1) {
        search = location.href.substring(qIdx);
        var hIdx = search.indexOf('#');
        if (hIdx !== -1) search = search.substring(0, hIdx);
      }
    }
    if (!search) return null;
    var match = /[?&]selected-area-id=([^&#]*)/.exec(search);
    if (!match) return null;
    var decoded = '';
    try {
      decoded = decodeURIComponent(match[1]);
    } catch (e) {
      return null;
    }
    return isValidAreaId(decoded) ? decoded : null;
  }

  function getHeaderTitle(th) {
    if (!th) return '';
    if (th.hasAttribute && th.hasAttribute('data-dbsext-orig-title')) {
      return th.getAttribute('data-dbsext-orig-title');
    }
    var fullText = (th.textContent || '').trim();
    if (th.querySelectorAll) {
      var customEls = th.querySelectorAll('[data-dbsext-collapse-hint], [data-dbsext-sort], [data-dbsext-filter]');
      if (customEls.length > 0) {
        var customText = '';
        for (var i = 0; i < customEls.length; i++) {
          customText += customEls[i].textContent || '';
        }
        if (customText) {
          fullText = fullText.replace(customText.trim(), '').trim();
        }
      }
    }
    return fullText;
  }

  function openUserLink(href) {
    if (!href) return;
    var targetWindow = typeof window !== 'undefined' ? window : global;
    if (targetWindow && typeof targetWindow.open === 'function') {
      var win = targetWindow.open(href, '_blank', 'noopener,noreferrer');
      if (win) {
        try { win.opener = null; } catch (e) {}
      }
    }
  }

  function handleUserLinkClick(event) {
    var href = event.currentTarget ? event.currentTarget._dbsextHref : null;
    if (!href) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    openUserLink(href);
  }

  function handleUserLinkKeydown(event) {
    if (event.key === 'Enter' || event.keyCode === 13) {
      var href = event.currentTarget ? event.currentTarget._dbsextHref : null;
      if (!href) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      openUserLink(href);
    }
  }

  var trackedCells = [];
  var trackedAnchors = [];
  var pendingSummaryCodes = {};
  var summaryReapplyScheduled = false;

  function shouldDeferUserSummaryForFullVehicleLoad() {
    if (!D.platform || !(D.platform.kind === 'extension' || D.platform.isUserScript)) return false;
    if (typeof location === 'undefined' || !/^\/vehicles\/?$/.test(location.pathname || '')) return false;
    var match = /[?&]page-size=(\d+)/.exec(location.search || '');
    return !match || parseInt(match[1], 10) < 1000;
  }

  function scheduleUserSummaryReapply() {
    if (summaryReapplyScheduled || typeof setTimeout !== 'function') return;
    summaryReapplyScheduled = true;
    setTimeout(function () {
      summaryReapplyScheduled = false;
      linkifyUserIds();
    }, 0);
  }

  function isUserLinkCell(el) {
    return !!el && trackedCells.indexOf(el) !== -1;
  }

  function isUserLinkAnchor(el) {
    return !!el && trackedAnchors.indexOf(el) !== -1;
  }

  function cleanupCell(cell) {
    if (!cell || !isUserLinkCell(cell)) return;

    delete cell._dbsextHref;
    if (cell._dbsextUserLinkBound) {
      cell._dbsextUserLinkBound = false;
      if (typeof cell.removeEventListener === 'function') {
        cell.removeEventListener('click', handleUserLinkClick);
        cell.removeEventListener('keydown', handleUserLinkKeydown);
      }
    }

    if (cell._dbsextOrigRole) {
      if (cell._dbsextOrigRole.has) {
        cell.setAttribute('role', cell._dbsextOrigRole.val);
      } else {
        cell.removeAttribute('role');
      }
      delete cell._dbsextOrigRole;
    } else {
      cell.removeAttribute('role');
    }

    if (cell._dbsextOrigTabindex) {
      if (cell._dbsextOrigTabindex.has) {
        cell.setAttribute('tabindex', cell._dbsextOrigTabindex.val);
      } else {
        cell.removeAttribute('tabindex');
      }
      delete cell._dbsextOrigTabindex;
    } else {
      cell.removeAttribute('tabindex');
    }

    if (cell._dbsextOrigTitle) {
      if (cell._dbsextOrigTitle.has) {
        cell.setAttribute('title', cell._dbsextOrigTitle.val);
        cell.title = cell._dbsextOrigTitle.val;
      } else {
        cell.removeAttribute('title');
        cell.title = '';
      }
      delete cell._dbsextOrigTitle;
    } else {
      cell.removeAttribute('title');
      cell.title = '';
    }

    if (cell.style) {
      if (cell._dbsextOrigCursor) {
        if (cell._dbsextOrigCursor.set) {
          if (typeof cell.style.setProperty === 'function') {
            cell.style.setProperty('cursor', cell._dbsextOrigCursor.val, cell._dbsextOrigCursor.prio || '');
          } else {
            cell.style.cursor = cell._dbsextOrigCursor.val;
          }
        } else {
          if (typeof cell.style.removeProperty === 'function') {
            cell.style.removeProperty('cursor');
          }
          cell.style.cursor = '';
        }
        delete cell._dbsextOrigCursor;
      } else {
        if (typeof cell.style.removeProperty === 'function') {
          cell.style.removeProperty('cursor');
        }
        cell.style.cursor = '';
      }

      if (cell._dbsextOrigTextDec) {
        if (cell._dbsextOrigTextDec.set) {
          if (typeof cell.style.setProperty === 'function') {
            cell.style.setProperty('text-decoration', cell._dbsextOrigTextDec.val, cell._dbsextOrigTextDec.prio || '');
          } else {
            cell.style.textDecoration = cell._dbsextOrigTextDec.val;
          }
        } else {
          if (typeof cell.style.removeProperty === 'function') {
            cell.style.removeProperty('text-decoration');
          }
          cell.style.textDecoration = '';
        }
        delete cell._dbsextOrigTextDec;
      } else {
        if (typeof cell.style.removeProperty === 'function') {
          cell.style.removeProperty('text-decoration');
        }
        cell.style.textDecoration = '';
      }
    }

    var idx = trackedCells.indexOf(cell);
    if (idx !== -1) {
      trackedCells.splice(idx, 1);
    }
  }

  function cleanupAnchor(anchor) {
    if (!anchor || !isUserLinkAnchor(anchor)) return;

    if (anchor._dbsextOrigHref) {
      if (anchor._dbsextOrigHref.has) {
        anchor.setAttribute('href', anchor._dbsextOrigHref.val);
      } else {
        anchor.removeAttribute('href');
      }
      delete anchor._dbsextOrigHref;
    }

    if (anchor._dbsextOrigTarget) {
      if (anchor._dbsextOrigTarget.has) {
        anchor.setAttribute('target', anchor._dbsextOrigTarget.val);
      } else {
        anchor.removeAttribute('target');
      }
      delete anchor._dbsextOrigTarget;
    }

    if (anchor._dbsextOrigRel) {
      if (anchor._dbsextOrigRel.has) {
        anchor.setAttribute('rel', anchor._dbsextOrigRel.val);
      } else {
        anchor.removeAttribute('rel');
      }
      delete anchor._dbsextOrigRel;
    }

    if (anchor._dbsextOrigTitle) {
      if (anchor._dbsextOrigTitle.has) {
        anchor.setAttribute('title', anchor._dbsextOrigTitle.val);
        anchor.title = anchor._dbsextOrigTitle.val;
      } else {
        anchor.removeAttribute('title');
        anchor.title = '';
      }
      delete anchor._dbsextOrigTitle;
    }

    delete anchor._dbsextCleaned;

    var idx = trackedAnchors.indexOf(anchor);
    if (idx !== -1) {
      trackedAnchors.splice(idx, 1);
    }
  }

  function neutralizeAnchor(anchor) {
    if (!anchor) return;
    if (!isUserLinkAnchor(anchor)) {
      anchor._dbsextOrigHref = { has: anchor.hasAttribute('href'), val: anchor.getAttribute('href') };
      anchor._dbsextOrigTarget = { has: anchor.hasAttribute('target'), val: anchor.getAttribute('target') };
      anchor._dbsextOrigRel = { has: anchor.hasAttribute('rel'), val: anchor.getAttribute('rel') };
      anchor._dbsextOrigTitle = { has: anchor.hasAttribute('title'), val: anchor.title || anchor.getAttribute('title') };
      trackedAnchors.push(anchor);
    }
    anchor.removeAttribute('href');
    anchor.removeAttribute('target');
    anchor.removeAttribute('rel');
    anchor.removeAttribute('title');
    anchor.title = '';
  }

  function ensureUserSummaryCols(headerTable, bodyTable, userColumnIndex) {
    if (!headerTable || !bodyTable) return;
    var headerGroups = headerTable.querySelectorAll('colgroup');
    var bodyGroups = bodyTable.querySelectorAll('colgroup');
    if (headerGroups.length !== 1 || bodyGroups.length !== 1) return;

    var headerGroup = headerGroups[0];
    var bodyGroup = bodyGroups[0];
    var headerCols = headerGroup.querySelectorAll('col');
    var bodyCols = bodyGroup.querySelectorAll('col');
    if (headerCols.length !== bodyCols.length || userColumnIndex >= headerCols.length) return;

    var marker = 'data-dbsext-user-summary-col';
    var firstHeader = headerCols[userColumnIndex + 1];
    var secondHeader = headerCols[userColumnIndex + 2];
    var alreadyInserted = firstHeader && secondHeader &&
      firstHeader.getAttribute(marker) === 'kind' && secondHeader.getAttribute(marker) === 'id';
    if (alreadyInserted) return;

    var firstBody = bodyCols[userColumnIndex + 1];
    var secondBody = bodyCols[userColumnIndex + 2];
    if (firstBody && secondBody && firstBody.getAttribute(marker) === 'kind' && secondBody.getAttribute(marker) === 'id') {
      return;
    }

    var kindHeaderCol = document.createElement('col');
    kindHeaderCol.setAttribute(marker, 'kind');
    kindHeaderCol.style.width = '140px';
    kindHeaderCol.style.minWidth = '140px';
    var idHeaderCol = document.createElement('col');
    idHeaderCol.setAttribute(marker, 'id');
    idHeaderCol.style.width = '140px';
    idHeaderCol.style.minWidth = '140px';
    var kindBodyCol = document.createElement('col');
    kindBodyCol.setAttribute(marker, 'kind');
    kindBodyCol.style.width = '140px';
    kindBodyCol.style.minWidth = '140px';
    var idBodyCol = document.createElement('col');
    idBodyCol.setAttribute(marker, 'id');
    idBodyCol.style.width = '140px';
    idBodyCol.style.minWidth = '140px';

    var headerRef = headerCols[userColumnIndex + 1] || null;
    var bodyRef = bodyCols[userColumnIndex + 1] || null;
    headerGroup.insertBefore(idHeaderCol, headerRef);
    headerGroup.insertBefore(kindHeaderCol, idHeaderCol);
    bodyGroup.insertBefore(idBodyCol, bodyRef);
    bodyGroup.insertBefore(kindBodyCol, idBodyCol);
  }

  function linkifyUserIds() {
    if (typeof document === 'undefined') return;

    var getAreaFn = (D.userSummary && typeof D.userSummary.getSelectedAreaId === 'function')
      ? D.userSummary.getSelectedAreaId
      : getSelectedAreaId;
    var areaId = getAreaFn();
    // エリア未選択でも追加2列は表示する。リンクだけを fail-closed にする。
        var isEligible = /^\/vehicles(\/?$|\/[^/]+\/histories\/?$)/.test(location.pathname);

    // 拡張版は vehicle-page-size.js が直後に本物のページ遷移で1000件表示へ開き直す。
    // 遷移前の初期件数へ照会を始めると無駄なPOSTと旧DOM向けcallbackが発生するため待つ。
    if (isEligible && shouldDeferUserSummaryForFullVehicleLoad()) return;

    var activeCells = [];
    var activeAnchors = [];

    if (isEligible) {
      var tables = document.querySelectorAll('.el-table');
      for (var t = 0; t < tables.length; t++) {
        var container = tables[t];
        var headerTable = container.querySelector('table.el-table__header');
        var bodyTable = container.querySelector('table.el-table__body');

        if (!headerTable && container.classList && container.classList.contains('el-table__header')) {
          headerTable = container;
        }
        if (!bodyTable && container.classList && container.classList.contains('el-table__body')) {
          bodyTable = container;
        }

        if (!headerTable || !bodyTable) continue;

        var ths = headerTable.querySelectorAll('th');
        var targetColIndex = -1;
        for (var i = 0; i < ths.length; i++) {
          var title = getHeaderTitle(ths[i]);
          if (title === 'ユーザ識別番号' || title === 'ユーザー識別情報') {
            targetColIndex = i;
            break;
          }
        }

        if (targetColIndex === -1) continue;

        // ヘッダに「会員区分」「ユーザーID」列を挿入（未挿入の場合）
        var userTh = ths[targetColIndex];
        if (userTh && userTh.parentElement) {
          var headerRow = userTh.parentElement;
          var nextHeaderSibling = userTh.nextSibling;
          var hasKindTh = nextHeaderSibling && nextHeaderSibling.hasAttribute && nextHeaderSibling.hasAttribute('data-dbsext-user-summary-th');
          if (!hasKindTh) {
            var kindTh = document.createElement('th');
            kindTh.setAttribute('data-dbsext-user-summary-th', '1');
            kindTh.textContent = '会員区分';
            if (userTh.className) kindTh.className = userTh.className;

            var idTh = document.createElement('th');
            idTh.setAttribute('data-dbsext-user-summary-th', '1');
            idTh.textContent = 'ユーザーID';
            if (userTh.className) idTh.className = userTh.className;

            headerRow.insertBefore(idTh, userTh.nextSibling);
            headerRow.insertBefore(kindTh, idTh);
          }
        }

        // ヘッダ/本文だけでなく、Element Plusのcolgroupにも2列を追加する。
        // これを欠くと後段の列幅制御とsort/filterが元の列位置を参照して崩れる。
        ensureUserSummaryCols(headerTable, bodyTable, targetColIndex);

        var rows = bodyTable.querySelectorAll('tbody tr');
        if (!rows || rows.length === 0) {
          rows = bodyTable.querySelectorAll('tr');
        }

        var codesToQuery = [];
        var cellBindingMap = []; // { cell, anchor, kindTd, idTd, code }

        for (var r = 0; r < rows.length; r++) {
          var row = rows[r];
          var tds = row.children;
          if (!tds || tds.length === 0) {
            tds = row.querySelectorAll('td');
          }
          if (targetColIndex >= tds.length) continue;
          var cell = tds[targetColIndex];

          // 行に「会員区分」「ユーザーID」セルを挿入（未挿入の場合）
          var kindTd = null;
          var idTd = null;
          var nextTdSibling = cell.nextSibling;
          if (nextTdSibling && nextTdSibling.hasAttribute && nextTdSibling.hasAttribute('data-dbsext-user-summary-td')) {
            kindTd = nextTdSibling;
            var afterKind = kindTd.nextSibling;
            if (afterKind && afterKind.hasAttribute && afterKind.hasAttribute('data-dbsext-user-summary-td')) {
              idTd = afterKind;
            }
          }

          if (!kindTd || !idTd) {
            kindTd = document.createElement('td');
            kindTd.setAttribute('data-dbsext-user-summary-td', '1');
            kindTd.textContent = '-';
            if (cell.className) kindTd.className = cell.className;

            idTd = document.createElement('td');
            idTd.setAttribute('data-dbsext-user-summary-td', '1');
            idTd.textContent = '-';
            if (cell.className) idTd.className = cell.className;

            row.insertBefore(idTd, cell.nextSibling);
            row.insertBefore(kindTd, idTd);
          }

          var existingLink = cell.querySelector('a');
          var rawText = existingLink ? existingLink.textContent : cell.textContent;
          var cellUserId = extractUserId(rawText);

          if (!cellUserId) {
            // 純正表示が '-' や空、無効値の場合は照会しない
            kindTd.textContent = '-';
            idTd.textContent = '-';
            if (existingLink && isUserLinkAnchor(existingLink)) {
              cleanupAnchor(existingLink);
            }
            if (isUserLinkCell(cell)) {
              cleanupCell(cell);
            }
            continue;
          }

          cellBindingMap.push({
            cell: cell,
            anchor: existingLink,
            kindTd: kindTd,
            idTd: idTd,
            code: cellUserId
          });

          // 純正の推測リンクもsummary確定までは無効化する。
          if (existingLink) {
            neutralizeAnchor(existingLink);
            if (activeAnchors.indexOf(existingLink) === -1) activeAnchors.push(existingLink);
          }

          if (codesToQuery.indexOf(cellUserId) === -1) {
            codesToQuery.push(cellUserId);
          }
        }

        // summary照会・反映関数
        var applySummaryToBinding = function (binding, summary) {
          var bCell = binding.cell;
          var bAnchor = binding.anchor;
          var bKindTd = binding.kindTd;
          var bIdTd = binding.idTd;
          var bCode = binding.code;

          var currentAnchor = bCell && bCell.querySelector ? bCell.querySelector('a') : null;
          var currentText = currentAnchor ? currentAnchor.textContent : (bCell ? bCell.textContent : '');
          if (!bCell || !(bCell.parentNode || bCell.parentElement) ||
              !bKindTd || !(bKindTd.parentNode || bKindTd.parentElement) ||
              !bIdTd || !(bIdTd.parentNode || bIdTd.parentElement) || extractUserId(currentText) !== bCode ||
              getAreaFn() !== areaId) {
            return false;
          }

          if (summary && summary.userKind) {
            var kindName = (D.userSummary && typeof D.userSummary.getUserKindDisplayName === 'function')
              ? D.userSummary.getUserKindDisplayName(summary.userKind)
              : summary.userKind;
            bKindTd.textContent = kindName || '-';
            bIdTd.textContent = summary.userId || '-';

            var buildUrlFn = (D.userSummary && typeof D.userSummary.buildUserDetailUrl === 'function')
              ? D.userSummary.buildUserDetailUrl
              : function (k, c, a) {
                  return '/users/' + String(k).toLowerCase().replace(/_/g, '-') + '/' + c + '?selected-area-id=' + encodeURIComponent(a);
                };
            var expectedHref = buildUrlFn(summary.userKind, bCode, areaId);

            if (expectedHref) {
              if (bAnchor) {
                if (isUserLinkCell(bCell)) {
                  cleanupCell(bCell);
                }
                bAnchor.setAttribute('href', expectedHref);
                bAnchor.setAttribute('target', '_blank');
                bAnchor.setAttribute('rel', 'noopener noreferrer');
                bAnchor.title = 'ユーザー詳細を別タブで開きます';
                if (activeAnchors.indexOf(bAnchor) === -1) {
                  activeAnchors.push(bAnchor);
                }
              } else {
                if (!isUserLinkCell(bCell)) {
                  bCell._dbsextOrigRole = { has: bCell.hasAttribute('role'), val: bCell.getAttribute('role') };
                  bCell._dbsextOrigTabindex = { has: bCell.hasAttribute('tabindex'), val: bCell.getAttribute('tabindex') };
                  bCell._dbsextOrigTitle = { has: bCell.hasAttribute('title'), val: bCell.title || bCell.getAttribute('title') };
                  var hasStyle = !!bCell.style;
                  var getPropVal = function (prop) {
                    if (!hasStyle) return '';
                    if (typeof bCell.style.getPropertyValue === 'function') {
                      return bCell.style.getPropertyValue(prop);
                    }
                    var camel = prop === 'text-decoration' ? 'textDecoration' : prop;
                    return bCell.style[camel] || '';
                  };
                  var getPropPrio = function (prop) {
                    if (!hasStyle) return '';
                    if (typeof bCell.style.getPropertyPriority === 'function') {
                      return bCell.style.getPropertyPriority(prop) || '';
                    }
                    return '';
                  };

                  var curVal = getPropVal('cursor');
                  var curPrio = getPropPrio('cursor');
                  bCell._dbsextOrigCursor = {
                    set: curVal !== '' || curPrio !== '',
                    val: curVal,
                    prio: curPrio
                  };

                  var decVal = getPropVal('text-decoration');
                  var decPrio = getPropPrio('text-decoration');
                  bCell._dbsextOrigTextDec = {
                    set: decVal !== '' || decPrio !== '',
                    val: decVal,
                    prio: decPrio
                  };
                  if (trackedCells.indexOf(bCell) === -1) {
                    trackedCells.push(bCell);
                  }
                }
                bCell._dbsextHref = expectedHref;
                bCell.setAttribute('role', 'link');
                bCell.setAttribute('tabindex', '0');
                bCell.title = 'ユーザー詳細を別タブで開きます';
                bCell.style.cursor = 'pointer';
                bCell.style.textDecoration = 'underline';

                if (!bCell._dbsextUserLinkBound) {
                  bCell._dbsextUserLinkBound = true;
                  if (typeof bCell.addEventListener === 'function') {
                    bCell.addEventListener('click', handleUserLinkClick);
                    bCell.addEventListener('keydown', handleUserLinkKeydown);
                  }
                }
                if (activeCells.indexOf(bCell) === -1) {
                  activeCells.push(bCell);
                }
              }
            }
          } else {
            // summary が確定していない（読み込み中）または notFound / 失敗
            bKindTd.textContent = '-';
            bIdTd.textContent = '-';
            // 推測リンクは出さない（確定前・失敗時はリンク解除）
            if (bAnchor) {
              neutralizeAnchor(bAnchor);
              if (activeAnchors.indexOf(bAnchor) === -1) activeAnchors.push(bAnchor);
            }
            if (isUserLinkCell(bCell)) {
              cleanupCell(bCell);
            }
          }
          return true;
        };

        if (D.userSummary && typeof D.userSummary.requestSummaries === 'function') {
          // 初期状態では推測リンクを出さない（一度未確定として処理）
          for (var b = 0; b < cellBindingMap.length; b++) {
            var binding = cellBindingMap[b];
            // キャッシュがあるか同期確認
            var cached = (typeof D.userSummary._getCacheMap === 'function') ? D.userSummary._getCacheMap()[binding.code] : null;
            if (cached && cached.userKind && (!cached.expiry || Date.now() <= cached.expiry)) {
              applySummaryToBinding(binding, cached);
            } else {
              applySummaryToBinding(binding, null);
            }
          }

          var codesToStart = [];
          for (var c = 0; c < codesToQuery.length; c++) {
            if (!pendingSummaryCodes[codesToQuery[c]]) {
              pendingSummaryCodes[codesToQuery[c]] = true;
              codesToStart.push(codesToQuery[c]);
            }
          }

          D.userSummary.requestSummaries(codesToStart, function (resolvedCode, summary) {
            delete pendingSummaryCodes[resolvedCode];
            var applied = false;
            for (var k = 0; k < cellBindingMap.length; k++) {
              if (cellBindingMap[k].code === resolvedCode) {
                applied = applySummaryToBinding(cellBindingMap[k], summary) || applied;
              }
            }
            // 1000件再描画等でcallbackが旧DOMを参照していた場合は、キャッシュから現DOMへ再適用する。
            if (!applied) scheduleUserSummaryReapply();
          });
        }
      }
    }

    for (var m = trackedCells.length - 1; m >= 0; m--) {
      var trackedCell = trackedCells[m];
      if (activeCells.indexOf(trackedCell) === -1) {
        cleanupCell(trackedCell);
      }
    }
    for (var n = trackedAnchors.length - 1; n >= 0; n--) {
      var trackedAnchor = trackedAnchors[n];
      if (activeAnchors.indexOf(trackedAnchor) === -1) {
        cleanupAnchor(trackedAnchor);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 2. 折りたたみセクション — ユーザ情報の表示条件だけ開いておく
  //
  // 現場確認により、ユーザ情報以外は「表示条件」も既定で閉じる。
  // ユーザ情報は検索しないと表が出ないため、入力に必要な表示条件だけ開いておく。
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // W1-2: 表示条件パネルの1段組化と検索実行後の自動畳み
  // ---------------------------------------------------------------------------

  var beforeNavigationReadyHooked = false;
  var finalizingNavigation = false;
  var lastNavigationFinalize = null;

  /** 対象パネルに属性を付ける（W1-2） */
  function markConditionPanels() {
    if (typeof document === 'undefined') return;
    var items = document.querySelectorAll('.el-collapse-item');
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var header = item.querySelector('.el-collapse-item__header');
      if (!header) continue;
      var headerText = (header.textContent || '').trim();
      var isCondition = headerText.indexOf('表示条件') !== -1 ||
        headerText.indexOf('検索条件') !== -1 ||
        headerText.indexOf('絞り込み条件') !== -1;
      if (isCondition) {
        var content = item.querySelector('.el-collapse-item__content');
        if (content) {
          content.setAttribute('data-dbsext-cond-panel', '1');
        }
      }
    }
  }

  var searchButtonHooked = false;

  /** 検索ボタンをクリックして、自動畳み印を消す（W1-2） */
  function hookSearchButtons() {
    if (typeof document === 'undefined' || searchButtonHooked) return;
    searchButtonHooked = true;
    document.addEventListener('click', function (event) {
      var btn = event.target;
      if (!btn || (btn.tagName !== 'BUTTON' && btn.getAttribute('role') !== 'button')) return;
      // 検索ボタンか判定：テキストが「検索」で、クラスに el-button--primary を含む
      if ((btn.textContent || '').trim() !== '検索') return;
      if (!btn.classList || !btn.classList.contains('el-button--primary')) return;
      // 検索ボタンなので、次の行出現で1回だけ畳むよう印を消す
      var panels = document.querySelectorAll('[data-dbsext-cond-panel]');
      for (var i = 0; i < panels.length; i++) {
        panels[i].removeAttribute('data-dbsext-autocollapsed');
      }
    }, true);
  }

  /** 表示条件パネルの結果チェック：行が出たら1回だけ畳む（W1-2） */
  function shouldAutoCollapseCondition(condPanel) {
    if (!condPanel) return false;
    // 既に自動で畳んだパネルは、ユーザーが手動で開き直した状態を尊重する。
    if (condPanel.hasAttribute('data-dbsext-autocollapsed')) return false;
    // 車両情報はURL変更後にもDOM差し替えが続くため、通常の再適用では畳まない。
    // 読み込みマスクを外す直前の最終イベントでのみ、完成済みDOMを畳む。
    if (typeof location !== 'undefined' && /^\/vehicles\/?$/.test(location.pathname || '')) {
      var pageSizeMatch = /[?&]page-size=(\d+)/.exec(location.search || '');
      if (!finalizingNavigation || !pageSizeMatch || parseInt(pageSizeMatch[1], 10) < 1000) return false;
      if (!document.querySelector('table.el-table__body tbody tr')) return false;
      condPanel.setAttribute('data-dbsext-autocollapsed', '1');
      return true;
    }
    // 結果表を探す：同じ親（内容エリア）の直後の表
    var parent = condPanel.parentElement;
    if (!parent) return false;
    // 「表示条件」の下には通常「結果表」が来る
    var bodyTable = parent.querySelector('table.el-table__body');
    if (!bodyTable) return false;
    var rows = bodyTable.querySelectorAll('tbody tr');
    if (!rows || rows.length === 0) return false;
    // 行が出た！1回だけ畳む
    condPanel.setAttribute('data-dbsext-autocollapsed', '1');
    return true;
  }

  function shouldKeepSectionOpen(headerText) {
    if (!headerText) return false;
    var isCondition = headerText.indexOf('表示条件') !== -1 ||
      headerText.indexOf('検索条件') !== -1 ||
      headerText.indexOf('絞り込み条件') !== -1;
    // 車種情報は初期状態でエリア選択→検索が必要。先に閉じると
    // vehicle-kinds.js のプルダウン操作と競合するため、結果が出るまで開いておく。
    if (typeof location !== 'undefined' && /^\/areas\/vehicle-kinds\/?$/.test(location.pathname || '') &&
        isCondition && !document.querySelector('table.el-table__body tbody tr')) {
      return true;
    }
    if (!isUsersPage()) return false;
    return isCondition;
  }

  function collapseSections() {
    if (typeof document === 'undefined') return;

    var items = document.querySelectorAll('.el-collapse-item');
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var header = item.querySelector('.el-collapse-item__header');
      if (!header) continue;
      var initialized = header.hasAttribute('data-dbsext-collapsed');
      if (!initialized) header.setAttribute('data-dbsext-collapsed', '1');

      var headerText = (header.textContent || '').trim();
      var keepOpen = shouldKeepSectionOpen(headerText);
      var shouldCollapseNow = !initialized && !keepOpen;
      var vehicleBulk = typeof location !== 'undefined' && /^\/vehicles\/?$/.test(location.pathname || '') &&
        (headerText.indexOf('一括車両状態変更') !== -1 || headerText.indexOf('一括車両操作') !== -1);
      // 初期描画後にポータルが同じパネルを再展開する場合がある。
      // 読み込みマスクを外す直前に一度だけ閉じ、以後の手動展開は尊重する。
      if (vehicleBulk && finalizingNavigation && !header._dbsextVehicleBulkFinalized) {
        header._dbsextVehicleBulkFinalized = true;
        shouldCollapseNow = true;
      }
      if (!initialized && keepOpen) {
        // 一時的な状態なのでDOM属性を増やさず、同一ノード上のプロパティで保持する。
        header._dbsextCollapsePending = true;
      } else if (initialized && !keepOpen && header._dbsextCollapsePending) {
        // 自動選択などの前提処理を待っていたパネルは、準備完了時を「初回」とみなす。
        shouldCollapseNow = true;
      }

      // 開閉できることが見て分かるようにヒントを足す
      if (!initialized && !header.querySelector('[data-dbsext-collapse-hint]')) {
        var hint = document.createElement('span');
        hint.setAttribute('data-dbsext-collapse-hint', '1');
        hint.textContent = '▼';
        hint.style.cssText = 'font-size:11px;opacity:0.5;margin-left:2px';
        header.appendChild(hint);
      }

      // W1-2: 条件パネルで、行が出たら1回だけ畳む
      var content = item.querySelector('.el-collapse-item__content');
      if (content && content.hasAttribute('data-dbsext-cond-panel')) {
        if (shouldAutoCollapseCondition(content)) {
          // 行が出た！1回だけ畳む
          keepOpen = false;
          shouldCollapseNow = true;
        } else {
          // まだ行が出ていない、または一度畳んだ後に手動で開かれた。
          keepOpen = true;
          shouldCollapseNow = false;
        }
      }

      // 初回（条件パネルは検索結果が初めて出た時）だけ、ネイティブのクリックで閉じる。
      // 再適用ではユーザーが手動で開いた状態を上書きしない。
      // クラスを直接操作すると Element Plus の内部状態とずれるため不可。
      if (shouldCollapseNow && !keepOpen && item.classList.contains('is-active')) {
        header._dbsextCollapsePending = false;
        header.click();
      }
    }
  }

  function hookBeforeNavigationReady() {
    if (typeof document === 'undefined' || beforeNavigationReadyHooked) return;
    beforeNavigationReadyHooked = true;
    document.addEventListener('dbsext:before-navigation-ready', function () {
      finalizingNavigation = true;
      try {
        markConditionPanels();
        collapseSections();
        var panels = document.querySelectorAll('[data-dbsext-cond-panel]');
        var marked = 0;
        for (var i = 0; i < panels.length; i++) {
          if (panels[i].hasAttribute('data-dbsext-autocollapsed')) marked++;
        }
        lastNavigationFinalize = {
          pathname: typeof location !== 'undefined' ? location.pathname : '',
          search: typeof location !== 'undefined' ? location.search : '',
          rowReady: !!document.querySelector('table.el-table__body tbody tr'),
          conditionPanels: panels.length,
          autoCollapsedPanels: marked
        };
      } finally {
        finalizingNavigation = false;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 3. ページサイズ最大化（車両情報）
  //
  // Element Plus のサイズ選択は el-select で、ドロップダウンは teleport で
  // body 直下へ描画される。前回の実装が動かなかった原因として次を想定し、
  // すべて潰してある。
  //   - クリック対象が `.el-select` のルートだった（開くのは内側の wrapper/input）
  //   - 待ち時間が短く、teleport 描画前に諦めていた
  //   - document 全体から `.el-select-dropdown__item` を拾い、別のドロップダウンを
  //     掴む可能性があった → **クリック後に現れた・表示されているものだけ**を見る
  //   - 一度失敗すると印を付けて二度と再挑戦しなかった → 成功するまで印を付けない
  // ---------------------------------------------------------------------------

  var TARGET_PAGE_SIZE = 1000;
  var sizeDoneFor = {};   // pathname ごとに一度だけ実行する
  var sizeRunning = false;

  /**
   * ドロップダウンの中身が「表示件数」のものか。
   * **項目が全部ただの数字**であることを条件にする。
   */
  function isSizeDropdown(node) {
    if (!node) return false;
    var items = node.querySelectorAll('.el-select-dropdown__item');
    if (items.length < 2) return false;
    for (var i = 0; i < items.length; i++) {
      if (!/^\d+$/.test((items[i].textContent || '').trim())) return false;
    }
    return true;
  }

  function dropdownById(id) {
    if (!id) return null;
    var el = document.getElementById(id);
    if (!el) return null;
    // popper が dropdown を包んでいる場合と、dropdown 自身が返る場合の両方に対応
    return (typeof el.closest === 'function' && el.closest('.el-select-dropdown')) || el;
  }

  /**
   * 表示件数のドロップダウンを引き当てる。
   *
   * **ここが2回失敗した箇所。** 実測（2026-08-07 `investigation/out/diag-sizes.json`）で分かったこと:
   *
   *   `.el-pagination__sizes` の select は
   *     aria-controls    = el-id-1024-72 → 中身は「更新しない / 15分」← **無関係**
   *     aria-describedby = el-id-1024-76 → 中身は「50 / 100 / 200 / 500」← **正解**
   *
   * Element Plus のこの版では `aria-controls` が隣のセレクタの id を指しており、
   * これを信じると自動更新間隔のドロップダウンを掴んでしまう
   * （実機ログ: `[dbsext] 表示件数を 15分 に変更`）。
   *
   * そこで **id を信用せず、中身で確かめる**。候補を順に試し、
   * 「項目が全部数字」のものだけを採用する。
   */
  function findSizeDropdown(select) {
    var wrapper = select.querySelector('.el-select__wrapper');
    var combobox = select.querySelector('[aria-controls]');
    var candidates = [
      dropdownById(wrapper && wrapper.getAttribute('aria-describedby')),
      dropdownById(combobox && combobox.getAttribute('aria-controls'))
    ];
    for (var i = 0; i < candidates.length; i++) {
      if (isSizeDropdown(candidates[i])) return candidates[i];
    }
    // それでも決まらなければ、画面全体から「数字だけ」のものを探す
    return numericOnlyDropdown();
  }

  /** 開いているか。Element Plus は aria-expanded を更新する */
  function isExpanded(select) {
    var combobox = select.querySelector('[aria-expanded]');
    return !!combobox && combobox.getAttribute('aria-expanded') === 'true';
  }

  /**
   * `aria-controls` が取れない版への退避。
   * **選択肢が全部ただの数字**のドロップダウンだけを候補にする。
   * 実測では他のドロップダウンは「更新しない/15分」「全て表示/閾値以下」「昇順/降順」等で、
   * 数字だけのものはページサイズ（50/100/200/500）に限られていた。
   */
  function numericOnlyDropdown() {
    var list = document.querySelectorAll('.el-select-dropdown');
    for (var i = 0; i < list.length; i++) {
      if (isSizeDropdown(list[i])) return list[i];
    }
    return null;
  }

  /**
   * 1000 があればそれ、無ければ最大値を返す。
   *
   * **選択肢は「数字だけ」のものに限る。** 実機で `\d+` の部分一致にしていたため、
   * 自動更新間隔の「15分」から 15 を拾って選んでしまった
   * （2026-08-07 実測ログ: `[dbsext] 表示件数を 15分 に変更`）。
   */
  function pickLargestOption(dropdown) {
    var items = dropdown.querySelectorAll('.el-select-dropdown__item');
    var best = null;
    var bestValue = -1;
    var exact = null;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.classList.contains('is-disabled')) continue;
      var text = (item.textContent || '').trim();
      if (!/^\d+$/.test(text)) continue;        // 「15分」「更新しない」は候補にしない
      var value = parseInt(text, 10);
      if (value === TARGET_PAGE_SIZE) exact = item;
      if (value > bestValue) { bestValue = value; best = item; }
    }
    return exact || best;
  }

  function currentPageSize(select) {
    // 実測の構造:
    //   .el-select__selected-item.el-select__input-wrapper.is-hidden > input(value="")
    //   .el-select__selected-item.el-select__placeholder > span "100"   ← 表示中の値はこちら
    // 先に placeholder を見ないと、隠しinputの空値を拾って NaN になる。
    var text = '';
    var display = select.querySelector('.el-select__placeholder');
    if (display) text = display.textContent || '';
    if (!text) {
      var input = select.querySelector('input');
      if (input) text = input.value || input.getAttribute('value') || '';
    }
    var matched = String(text).match(/\d+/);
    return matched ? parseInt(matched[0], 10) : NaN;
  }

  /** el-select を開くための実クリック対象。Element Plus の版差を吸収する */
  function selectTrigger(select) {
    return select.querySelector('.el-select__wrapper') ||
      select.querySelector('.el-input__inner') ||
      select.querySelector('.el-input__wrapper') ||
      select;
  }

  function maximizePageSize() {
    if (typeof document === 'undefined') return;
    if (!isVehiclesPage()) return;
    // 拡張版では vehicle-pagesize.js が「1000件表示（実ページ遷移方式）」を
    // 別途担う。ここでのドロップダウン操作（最大500）は**ブックマークレット版
    // 専用の代替手段**として残す。両方を同時に走らせると、ドロップダウンを
    // 500へ変えている最中に vehicle-pagesize.js が遷移を起こす、といった
    // 競合の余地が生まれるため、拡張版ではここを止める。
    if (D.platform && (D.platform.kind === 'extension' || D.platform.isUserScript)) return;
    if (sizeRunning || sizeDoneFor[location.pathname]) return;

    // **`.el-pagination__sizes` の中の select だけを対象にする。**
    // 以前は見つからないとき `pagination.querySelector('.el-select')` へ退避していたが、
    // ページャの中には自動更新間隔など別の select も居るため誤爆した。
    // 見つからないときは何もせず、次の再適用にゆだねる（印を付けないので再挑戦される）。
    var sizesHost = document.querySelector('.el-pagination__sizes');
    if (!sizesHost) return;
    var select = sizesHost.querySelector('.el-select');
    if (!select) return;

    var current = currentPageSize(select);
    if (current >= TARGET_PAGE_SIZE) {
      sizeDoneFor[location.pathname] = true;
      return;
    }

    sizeRunning = true;
    selectTrigger(select).click();

    // teleport + アニメーションを待つ。setInterval は契約で禁止のため再帰 setTimeout。
    var attempts = 0;
    (function waitForDropdown() {
      attempts++;

      // 開いたことを aria-expanded で確認してから中身を読む
      var opened = null;
      if (isExpanded(select)) {
        opened = findSizeDropdown(select);
      }

      if (opened) {
        var option = pickLargestOption(opened);
        if (option) {
          var label = (option.textContent || '').trim();
          option.click();
          sizeDoneFor[location.pathname] = true;
          // 本当に反映されたかを確かめる。掴む相手を間違えると
          // 「選んだのに変わらない」という静かな失敗になるため。
          setTimeout(function () {
            var now = currentPageSize(select);
            if (String(now) === label) {
              log('表示件数を ' + label + ' に変更');
            } else {
              log('表示件数を ' + label + ' に変えたが表示は ' + now + ' のまま', true);
              sizeDoneFor[location.pathname] = false;
            }
          }, 400);
        } else {
          log('表示件数の選択肢（数字のみ）が見つからない', true);
        }
        sizeRunning = false;
        return;
      }

      if (attempts >= 30) {   // 100ms × 30 = 約3秒
        log('表示件数のドロップダウンを特定できない（aria-controls も数字専用も不発）', true);
        sizeRunning = false;
        return;
      }
      setTimeout(waitForDropdown, 100);
    })();
  }

  // ---------------------------------------------------------------------------
  // W1-4: ポート選択ドロップダウン並び替え (REMARK-M1-TELEPORT)
  // ---------------------------------------------------------------------------

  function findSelectByLabel(labelText) {
    if (typeof document === 'undefined') return null;

    // 1. ラベル要素から探索（W0実測構造: label.contents と .el-form-item が兄弟関係）
    var labels = document.querySelectorAll('label, .el-form-item__label');
    for (var l = 0; l < labels.length; l++) {
      var lbl = labels[l];
      var text = (lbl.textContent || '').trim();
      if (text === labelText || (text.indexOf(labelText) !== -1 && text.indexOf('車両状態') === -1 && text.indexOf('ブロック') === -1)) {
        // 親枠（.flex / 行コンテナなど）から .el-select を探す
        var parent = lbl.parentElement;
        if (parent) {
          var sel = parent.querySelector('.el-select');
          if (sel) return sel;
          // 親の親（2段組枠など）からも探す
          var grand = parent.parentElement;
          if (grand) {
            var grandSel = grand.querySelector('.el-select');
            if (grandSel) return grandSel;
          }
        }
        // 次の兄弟要素から探す
        var sibling = lbl.nextElementSibling;
        while (sibling) {
          if (sibling.classList && sibling.classList.contains('el-select')) return sibling;
          var sibSel = sibling.querySelector ? sibling.querySelector('.el-select') : null;
          if (sibSel) return sibSel;
          sibling = sibling.nextElementSibling;
        }
      }
    }

    // 2. フォールバック: .el-select から探索（従来の .el-form-item 内に label がある場合）
    var selects = document.querySelectorAll('.el-select');
    for (var i = 0; i < selects.length; i++) {
      var select = selects[i];
      var formItem = (typeof select.closest === 'function') ? select.closest('.el-form-item') : null;
      if (!formItem && select.parentElement) {
        var p = select.parentElement;
        while (p) {
          if (p.classList && p.classList.contains('el-form-item')) {
            formItem = p;
            break;
          }
          p = p.parentElement;
        }
      }
      if (formItem) {
        var formLabel = formItem.querySelector('.el-form-item__label');
        if (formLabel && (formLabel.textContent || '').indexOf(labelText) !== -1) {
          return select;
        }
      }
    }
    return null;
  }

  function isDropdownVisible(el) {
    if (!el) return false;
    var curr = el;
    while (curr) {
      if (curr.nodeType && curr.nodeType !== 1) break;
      if (curr.getAttribute && curr.getAttribute('aria-hidden') === 'true') return false;
      if (curr.hasAttribute && curr.hasAttribute('hidden')) return false;
      if (curr.classList) {
        if (curr.classList.contains('is-hidden') ||
            curr.classList.contains('hidden') ||
            curr.classList.contains('el-zoom-in-top-leave-active') ||
            curr.classList.contains('el-zoom-in-top-leave-to') ||
            curr.classList.contains('v-leave-active') ||
            curr.classList.contains('v-leave-to')) {
          return false;
        }
      }
      if (curr.style) {
        if (curr.style.display === 'none') return false;
        if (curr.style.visibility === 'hidden' || curr.style.visibility === 'collapse') return false;
      }
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          var cs = window.getComputedStyle(curr);
          if (cs) {
            if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') {
              return false;
            }
          }
        } catch (e) {}
      }
      if (typeof curr.checkVisibility === 'function') {
        try {
          if (!curr.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) {
            return false;
          }
        } catch (e) {}
      }
      if (curr.tagName === 'BODY' || curr.tagName === 'HTML') {
        break;
      }
      curr = curr.parentElement || curr.parentNode;
    }
    return true;
  }

  function isPortDropdown(node) {
    if (!node) return false;
    var dropdown = (node.classList && node.classList.contains('el-select-dropdown')) ? node : (node.querySelector ? node.querySelector('.el-select-dropdown') : null);
    if (!dropdown) return false;

    // 非表示・stale なドロップダウンを堅牢に除外 (REMARK-M1-TELEPORT: computed/visibility/class/ancestors)
    if (!isDropdownVisible(dropdown)) return false;

    if (isSizeDropdown(dropdown)) return false;

    var items = dropdown.querySelectorAll('.el-select-dropdown__item');
    if (items.length === 0) return false;

    // docs/17 実測値（ブロック・車両状態22件）に基づく既知の非ポート選択肢を除外 (REMARK-M1-TELEPORT: fail-closed)
    // 「金沢市役所」のように、ポート名がブロック名の一部を含む場合がある。
    // ブロック固有の候補だけは完全一致で除外し、状態候補は従来どおり部分一致で除外する。
    var forbiddenExact = ['金沢市', '野々市', 'ブロック'];
    var forbiddenWords = [
      'AT未装着', '利用可能', '利用中', '一時駐輪', '予約中', '配置中', '回収中',
      '要回収', 'ポート外乗り捨て', 'メンテナンス', 'AT異常', '故障中', '充電中',
      '返却不可', '更新しない', '車両状態', '状態'
    ];
    for (var i = 0; i < items.length; i++) {
      var txt = (items[i].textContent || '').trim();
      if (forbiddenExact.indexOf(txt) !== -1) return false;
      for (var f = 0; f < forbiddenWords.length; f++) {
        if (txt.indexOf(forbiddenWords[f]) !== -1) {
          return false;
        }
      }
    }
    return true;
  }

  function findPortDropdown(select) {
    if (!select) return null;
    var wrapper = select.querySelector('.el-select__wrapper');
    var combobox = select.querySelector('[aria-controls]');
    var input = select.querySelector('input');
    var selectId = (select.getAttribute && select.getAttribute('id')) || select.id;
    var inputId = input && ((input.getAttribute && input.getAttribute('id')) || input.id);

    var candidates = [
      dropdownById(wrapper && wrapper.getAttribute('aria-describedby')),
      dropdownById(combobox && combobox.getAttribute('aria-controls')),
      dropdownById(select.getAttribute && select.getAttribute('aria-controls')),
      dropdownById(select.getAttribute && select.getAttribute('aria-owns')),
      dropdownById(input && input.getAttribute && input.getAttribute('aria-controls')),
      dropdownById(input && input.getAttribute && input.getAttribute('aria-describedby')),
      dropdownById(input && input.getAttribute && input.getAttribute('aria-owns'))
    ];
    for (var i = 0; i < candidates.length; i++) {
      var cand = candidates[i];
      if (cand && isPortDropdown(cand)) {
        return (cand.classList && cand.classList.contains('el-select-dropdown')) ? cand : (cand.querySelector ? cand.querySelector('.el-select-dropdown') : cand);
      }
    }

    // aria-labelledby による明示的な紐付けを探索
    if (selectId || inputId) {
      var dropdowns = document.querySelectorAll('.el-select-dropdown');
      for (var d = 0; d < dropdowns.length; d++) {
        var dd = dropdowns[d];
        var parent = dd.parentElement || dd;
        var labelledBy = (dd.getAttribute && dd.getAttribute('aria-labelledby')) || (parent.getAttribute && parent.getAttribute('aria-labelledby'));
        if (labelledBy && (labelledBy === selectId || labelledBy === inputId)) {
          if (isPortDropdown(dd)) {
            return dd;
          }
        }
      }
    }

    // 安定した紐付け（aria/id）が存在しない無関係なグローバルドロップダウンは決して拾わない (REMARK-M1-TELEPORT: fail-closed)
    return null;
  }

  function sortPortDropdownItems(select, optionalDropdown) {
    var portSortKey = (D.tableKit && D.tableKit.portSortKey) || (D.tableTools && D.tableTools.portSortKey);
    if (!portSortKey) return false;

    var dropdown = optionalDropdown || findPortDropdown(select);
    if (!dropdown) return false;

    var list = dropdown.querySelector('.el-select-dropdown__list');
    if (!list) return false;

    var items = list.querySelectorAll('.el-select-dropdown__item');
    if (items.length === 0) return false;

    var signatureParts = [];
    for (var s = 0; s < items.length; s++) {
      signatureParts.push((items[s].textContent || '').trim());
    }
    var signature = signatureParts.join('\u0001');

    // 各項目のテキストと sort key を集める
    var itemData = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var text = (item.textContent || '').trim();
      var key = portSortKey(text);
      itemData.push({ element: item, text: text, key: key });
    }

    // sort key で並べ替える（タプル比較）
    itemData.sort(function (a, b) {
      if (a.key[0] !== b.key[0]) return a.key[0] - b.key[0];
      if (a.key[1] !== b.key[1]) return a.key[1].localeCompare(b.key[1]);
      if (a.key[2] !== b.key[2]) return a.key[2] - b.key[2];
      return a.key[3].localeCompare(b.key[3], undefined, { numeric: true, sensitivity: 'base' });
    });

    // style.order で視覚順を変える（DOM 移動なし）
    for (var j = 0; j < itemData.length; j++) {
      itemData[j].element.style.order = j;
    }

    // リストコンテナに display:flex を設定（order を有効にするため）
    if (list.style) {
      list.style.display = 'flex';
      list.style.flexDirection = 'column';
      // テーマ側で display に !important が付く版でも order を有効にする。
      if (typeof list.style.setProperty === 'function') {
        list.style.setProperty('display', 'flex', 'important');
        list.style.setProperty('flex-direction', 'column', 'important');
      }
    }
    for (var k = 0; k < itemData.length; k++) {
      if (itemData[k].element.style && typeof itemData[k].element.style.setProperty === 'function') {
        itemData[k].element.style.setProperty('order', String(k), 'important');
      }
    }

    list._dbsextPortSorted = true;
    list._dbsextPortSortSignature = signature;
    return true;
  }

  var portSortObserver = null;
  var portSortSelect = null;
  var portSortPendingUntil = 0;
  var portSortGeneration = 0;

  function setPortSortSelect(select) {
    if (portSortSelect !== select) {
      portSortGeneration++;
      // select の世代が変わったら、旧画面の open intent を必ず破棄する。
      portSortPendingUntil = 0;
    }
    portSortSelect = select;
  }

  function isNodeConnectedToDocument(node) {
    if (!node || typeof document === 'undefined') return false;
    if (typeof node.isConnected === 'boolean') return node.isConnected;
    if (document.documentElement && typeof document.documentElement.contains === 'function') {
      return document.documentElement.contains(node);
    }
    var current = node;
    while (current) {
      if (current === document.body) return true;
      current = current.parentElement || current.parentNode;
    }
    return false;
  }

  function isPortSortContextValid(select, route, generation) {
    if (typeof location !== 'undefined' && location.pathname !== route) return false;
    if (select !== portSortSelect || generation !== portSortGeneration) return false;
    return isNodeConnectedToDocument(select);
  }

  function isNodeWithin(node, ancestor) {
    var current = node;
    while (current) {
      if (current === ancestor) return true;
      current = current.parentElement || current.parentNode;
    }
    return false;
  }

  function hasPortDropdownSelector(node) {
    if (!node) return false;
    if (node.classList && (node.classList.contains('el-select-dropdown') ||
        node.classList.contains('el-select-dropdown__list') ||
        node.classList.contains('el-select-dropdown__item'))) return true;
    return typeof node.querySelector === 'function' && !!node.querySelector(
      '.el-select-dropdown, .el-select-dropdown__list, .el-select-dropdown__item'
    );
  }

  function portDropdownMutationRelevant(records, dropdown) {
    for (var r = 0; r < records.length; r++) {
      var record = records[r];
      if (isNodeWithin(record.target, dropdown)) return true;
      var added = record.addedNodes || [];
      for (var a = 0; a < added.length; a++) {
        if (isNodeWithin(added[a], dropdown) || hasPortDropdownSelector(added[a])) return true;
      }
    }
    return false;
  }

  function portDropdownNeedsSort(dropdown) {
    if (!dropdown || typeof dropdown.querySelector !== 'function') return false;
    var list = dropdown.querySelector('.el-select-dropdown__list');
    if (!list) return false;
    var items = list.querySelectorAll('.el-select-dropdown__item');
    if (!items || items.length === 0) return false;
    var parts = [];
    for (var i = 0; i < items.length; i++) {
      parts.push((items[i].textContent || '').trim());
    }
    return list._dbsextPortSortSignature !== parts.join('\u0001');
  }

  function ensurePortSortObserver() {
    if (portSortObserver || typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) return;
    portSortObserver = new MutationObserver(function (records) {
      var route = (typeof location !== 'undefined') ? (location.pathname || '') : '';
      if (!/^\/vehicle-states\/?$/.test(route)) {
        portSortPendingUntil = 0;
        return;
      }
      var select = portSortSelect;
      if (!isNodeConnectedToDocument(select)) {
        // 旧画面の open intent を新画面へ引き継がない。新しい select は
        // core の再適用から hookPortSelect() が明示的に登録する。
        setPortSortSelect(null);
        portSortPendingUntil = 0;
        return;
      }
      if (!select) return;
      var generation = portSortGeneration;
      // Teleport の popper/list は click 後に遅れて childList として現れる。
      // 「開いている」または直近の open intent 中だけ試し、他画面には触れない。
      var pending = Date.now() < portSortPendingUntil;
      if (!pending && !isExpanded(select)) return;
      if (!isPortSortContextValid(select, route, generation)) return;
      var dropdown = findPortDropdown(select);
      if (!dropdown || !portDropdownMutationRelevant(records || [], dropdown)) return;
      if (!portDropdownNeedsSort(dropdown)) return;
      if (sortPortDropdownItems(select, dropdown)) {
        portSortPendingUntil = Math.max(portSortPendingUntil, Date.now() + 250);
      }
    });
    portSortObserver.observe(document.body, { childList: true, subtree: true });
  }

  function schedulePortSort(select) {
    var attempts = 0;
    var maxAttempts = 80; // 25ms × 80 = 約2秒。遅いTeleport/160件描画にも追随する。
    setPortSortSelect(select);
    var route = (typeof location !== 'undefined') ? (location.pathname || '') : '';
    var generation = portSortGeneration;
    portSortPendingUntil = Date.now() + 2000;
    ensurePortSortObserver();
    function retry() {
      if (!isPortSortContextValid(select, route, generation)) return;
      attempts++;
      var done = sortPortDropdownItems(select);
      if (!done && attempts < maxAttempts) {
        setTimeout(retry, 25);
      }
    }
    retry();
  }

  function hookPortSelect() {
    if (typeof document === 'undefined') return;
    if (typeof location !== 'undefined' && !/^\/vehicle-states\/?$/.test(location.pathname || '')) return;

    var select = findSelectByLabel('ポート');
    if (!select) return; // DOM未生成時はフック済みにしない（次回再試行）

    var trigger = selectTrigger(select);
    if (!trigger) return;

    // 要素プロパティで冪等化（core ATTR_KIND を汚さない）
    setPortSortSelect(select);
    ensurePortSortObserver();
    if (trigger._dbsextPortHooked) return;
    trigger._dbsextPortHooked = true;

    trigger.addEventListener('click', function () {
      schedulePortSort(select);
    }, true);

    // 既に開いている場合はソート実行
    if (isExpanded(select)) {
      sortPortDropdownItems(select);
    }
  }

  // ---------------------------------------------------------------------------
  // 法人契約情報利用履歴: 500件表示最適化 & 全件ファイル出力（TSV）救済フック
  // ---------------------------------------------------------------------------

  var CORPORATE_HISTORIES_HEADERS = [
    '乗車ID ※乗車識別番号',
    'ユーザ識別番号',
    '料金設定名',
    '請求項目',
    '請求金額',
    '料金合計',
    '貸出料金',
    '延長料金',
    '基本・オプション料金',
    '請求項目追加',
    '更新日時',
    '更新理由',
    '月次決済/都度決済',
    '貸出-ポート名',
    '貸出-日時',
    '返却-ポート名',
    '返却-日時',
    '車両識別番号',
    '返却種別',
    '利用エリア名'
  ];

  function isCorporateClientHistoriesPage() {
    return typeof location !== 'undefined' && /^\/corporate-clients\/[^/]+\/histories(\/|$)/.test(location.pathname || '');
  }

  function getQueryParam(search, key) {
    if (!search) return '';
    var re = new RegExp('[?&]' + key + '=([^&#]*)');
    var m = search.match(re);
    return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '';
  }

  function setQueryParam(search, key, value) {
    var s = search ? search.replace(/^\?/, '') : '';
    var parts = s ? s.split('&') : [];
    var replaced = false;
    for (var i = 0; i < parts.length; i++) {
      var pair = parts[i].split('=');
      if (pair[0] === key) {
        parts[i] = key + '=' + encodeURIComponent(value);
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      parts.push(key + '=' + encodeURIComponent(value));
    }
    return '?' + parts.join('&');
  }

  function formatTsvCell(val) {
    if (val == null) return '';
    var s = String(val).replace(/\r\n|\r/g, '\n');
    var hasSpecial = s.indexOf('\t') !== -1 || s.indexOf('\n') !== -1 || s.indexOf('"') !== -1;
    if (s.indexOf('"') !== -1) {
      s = s.replace(/"/g, '""');
    }
    return hasSpecial ? '"' + s + '"' : s;
  }

  function buildTsvText(headers, rows) {
    var lines = [];
    if (headers && headers.length) {
      lines.push(headers.map(formatTsvCell).join('\t'));
    }
    for (var i = 0; i < rows.length; i++) {
      lines.push(rows[i].map(formatTsvCell).join('\t'));
    }
    return '\ufeff' + lines.join('\r\n') + '\r\n';
  }

  function formatTimestamp(d) {
    var date = d || new Date();
    var y = date.getFullYear();
    var m = String(date.getMonth() + 1).padStart(2, '0');
    var day = String(date.getDate()).padStart(2, '0');
    var h = String(date.getHours()).padStart(2, '0');
    var min = String(date.getMinutes()).padStart(2, '0');
    var s = String(date.getSeconds()).padStart(2, '0');
    return '' + y + m + day + h + min + s;
  }

  function triggerDownload(filename, content, mimeType) {
    if (typeof document === 'undefined') return;
    var BlobCtor = typeof Blob !== 'undefined' ? Blob : (typeof window !== 'undefined' && window.Blob ? window.Blob : (typeof globalThis !== 'undefined' && globalThis.Blob ? globalThis.Blob : null));
    var UrlCtor = typeof URL !== 'undefined' ? URL : (typeof window !== 'undefined' && window.URL ? window.URL : (typeof globalThis !== 'undefined' && globalThis.URL ? globalThis.URL : null));
    if (!BlobCtor || !UrlCtor || typeof UrlCtor.createObjectURL !== 'function') {
      return;
    }
    var blob = new BlobCtor([content], { type: mimeType || 'text/tab-separated-values;charset=utf-8' });
    var url = UrlCtor.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a); // dbsext:own-ui
      if (typeof UrlCtor.revokeObjectURL === 'function') UrlCtor.revokeObjectURL(url);
    }, 100);
  }

  function exportCorporateHistoriesFromDom() {
    if (typeof document === 'undefined') return false;

    // 1. カレンダー以外の el-table__body を探す
    var tables = document.querySelectorAll('table.el-table__body');
    var targetTable = null;
    for (var i = 0; i < tables.length; i++) {
      var t = tables[i];
      if (t.classList.contains('el-date-table')) continue;
      if (t.closest && t.closest('.el-picker-panel, .el-date-picker')) continue;
      targetTable = t;
      break;
    }
    if (!targetTable) {
      targetTable = document.querySelector('.el-table table.el-table__body') ||
                    document.querySelector('.el-table__body-wrapper table');
    }
    if (!targetTable) {
      log('法人契約利用履歴: テーブルが見つかりません', true);
      return false;
    }

    var rows = [];
    var trs = targetTable.querySelectorAll('tr');
    for (var j = 0; j < trs.length; j++) {
      var tr = trs[j];
      if (tr.classList && (tr.classList.contains('el-table__empty-block') || tr.classList.contains('el-table__empty-text'))) {
        continue;
      }
      var tds = tr.querySelectorAll('td');
      if (!tds || tds.length === 0) continue;

      var row = [];
      for (var k = 0; k < tds.length; k++) {
        var cellText = (tds[k].textContent || '').trim();
        row.push(cellText);
      }
      if (row.length > 0) {
        rows.push(row);
      }
    }

    if (rows.length === 0) {
      log('法人契約利用履歴: 行が0件です', true);
      return false;
    }

    var filename = 'CorporateContractInfoUsingHistoryList_' + formatTimestamp() + '.tsv';
    var tsv = buildTsvText(CORPORATE_HISTORIES_HEADERS, rows);
    triggerDownload(filename, tsv, 'text/tab-separated-values;charset=utf-8');
    return true;
  }

  function ensureCorporateHistoriesPageSize() {
    if (typeof location === 'undefined') return;
    if (!isCorporateClientHistoriesPage()) return;
    var search = location.search || '';
    // 画面URLはkebab-case、API要求はcamelCase。旧形式のURLも受け付ける。
    var hasPeriod = (getQueryParam(search, 'search-target-date-from') && getQueryParam(search, 'search-target-date-to')) ||
      (getQueryParam(search, 'searchTargetDateFrom') && getQueryParam(search, 'searchTargetDateTo'));
    if (hasPeriod) {
      var ps = getQueryParam(search, 'page-size');
      if (!ps || parseInt(ps, 10) < 500) {
        var newSearch = setQueryParam(search, 'page-size', '500');
        if (location.search !== newSearch) {
          if (typeof location.replace === 'function') {
            location.replace(location.pathname + newSearch);
          } else {
            location.search = newSearch;
          }
        }
      }
    }
  }

  function hookCorporateHistoriesExport() {
    if (!isCorporateClientHistoriesPage()) return;
    if (typeof document === 'undefined') return;

    // 1. page-size=500 の自動調整
    ensureCorporateHistoriesPageSize();

    // 2. 「検索」ボタンに page-size=500 注入フック
    var buttons = document.querySelectorAll('button, a, [role="button"]');
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      var text = (btn.textContent || '').trim();

      // 検索ボタン: クリック時に page-size=500 を確実に維持
      if (text === '検索' && !btn._dbsextSearchHooked) {
        btn._dbsextSearchHooked = true;
        btn.addEventListener('click', function () {
          setTimeout(function () {
            ensureCorporateHistoriesPageSize();
          }, 300);
        }, false);
      }

      // ファイル出力ボタン: キャプチャフェーズで先回りし、画面の表（500件全件）からTSVを同期出力
      if (text.indexOf('ファイル出力') !== -1 && !btn._dbsextExportHooked) {
        btn._dbsextExportHooked = true;
        btn.addEventListener('click', function (e) {
          if (e) {
            if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
            if (typeof e.preventDefault === 'function') e.preventDefault();
          }
          exportCorporateHistoriesFromDom();
        }, true);
      }
    }
  }


    D.uiTweaks = {
    apply: function () {
      if (typeof document === 'undefined' || !document.body) return;
      recoverSsrForbiddenError();
      markBackButtons();
      linkifyUserIds();
      carryVehicleStatePortToVehicleLinks();
      openRowLinksInNewTab();
      hookBeforeNavigationReady();
      markConditionPanels();
      collapseSections();
      maximizePageSize();
      hookSearchButtons();
      hookPortSelect();  // W1-4
      hookCorporateHistoriesExport();
    },

    // 検証用（テストから状態を覗くため）
    _state: function () {
      return {
        recoverSsrForbiddenError: recoverSsrForbiddenError,
        sizeDoneFor: sizeDoneFor,
        lastNavigationFinalize: lastNavigationFinalize,
        exportCorporateHistoriesFromDom: exportCorporateHistoriesFromDom,
        buildTsvText: buildTsvText,
        formatTsvCell: formatTsvCell,
        ensureCorporateHistoriesPageSize: ensureCorporateHistoriesPageSize,
        carryVehicleStatePortToVehicleLinks: carryVehicleStatePortToVehicleLinks,
        setHrefQueryParam: setHrefQueryParam,
        CORPORATE_HISTORIES_HEADERS: CORPORATE_HISTORIES_HEADERS
      };
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 車両情報 1000台デフォルトモード
 *
 * **Chrome拡張版（同梱版・配信版）専用機能。ブックマークレット版では動かさない。**
 *
 * ---------------------------------------------------------------------------
 * 経緯（2026-08-10 実機実測で確定）
 * ---------------------------------------------------------------------------
 * 過去2回、別の方式が失敗している。
 *
 *   1. `history.pushState`/`replaceState` で `page-size=1000` をURLへ注入する方式
 *      → **URLは変わるがポータルは読まない**（表示は100のまま）。実機で確定済み（B-1）。
 *   2. 上記を踏まえドロップダウンを実際に操作する方式に戻したが、
 *      選択肢は `50/100/200/500` の4つしかなく、**1000は選べない**。
 *
 * **今回わかったこと**: `history.pushState` ではなく**本物のページ遷移**
 * （`location.href`/`location.replace`）で `?page-size=1000` を含んだ状態で
 * `/vehicles` を開くと、ポータルは実際に1000件表示で応答する
 * （実機スクリーンショットで確認。ページャに「1000」と表示され、779件が
 * 1ページに収まった）。**ただし遷移後に「検索」ボタンを押し直すと、
 * ページサイズが100へ戻ってしまう**ため、遷移した状態をそのまま使い、
 * 拡張側から検索ボタンを押してはいけない。
 *
 * 当時この方式を試したのはブックマークレット版のみで、
 * **本物のページ遷移＝ブックマークレットが失われる**ため、実用にならなかった。
 * 今は拡張機能自体が毎ページロードで確実に再注入されるため、
 * 「遷移し直す」ことを機能の前提にできる。
 *
 * ---------------------------------------------------------------------------
 * 発火条件（暴走・無限リロードを防ぐための歯止め）
 * ---------------------------------------------------------------------------
 *   - `/vehicles` にいる
 *   - URLに `page-size` が**まだ十分な値で入っていない**（初回訪問、または
 *     利用者が明示的にドロップダウンで小さい値へ変えた直後ではない状態）
 *   - **エリアが選択済み**（未選択のまま遷移しても意味がなく、
 *     「未選択」表示のままリロードを繰り返す事故を避ける）
 *   - 同じ読み込みの中で一度試したら、たとえ失敗しても**再挑戦しない**
 *     （エリア未選択が続く限り待ち、選択されたら初めて1回だけ遷移する）
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var DESIRED_PAGE_SIZE = 1000;
  var AREA_LABEL_RE = /エリア(未選択|選択中)/;

  var triedThisLoad = false;

  function isVehiclesPage() {
    return typeof location !== 'undefined' && /^\/vehicles(\/|$)/.test(location.pathname);
  }

  /**
   * 現在のURLが「すでに十分なpage-sizeを持っている」か。
   * 利用者がドロップダウンで500等へ手動で変えたときも、
   * ポータルはURLへ書き戻す（実測）ため、この判定だけで両立できる。
   */
  function hasSufficientPageSize() {
    if (typeof location === 'undefined') return true;
    var m = location.search.match(/[?&]page-size=(\d+)/);
    if (!m) return false;
    return parseInt(m[1], 10) >= DESIRED_PAGE_SIZE;
  }

  /** state-forms.js と同じ判定（重複を避けるため揃えてある） */
  function getHeaderAreaElement() {
    if (typeof document === 'undefined') return null;
    var exact = document.querySelector('p.col-span-3.cursor-pointer.text-right');
    if (exact && AREA_LABEL_RE.test(exact.textContent || '')) return exact;

    var candidates = document.querySelectorAll('.cursor-pointer');
    var best = null;
    var bestLen = Infinity;
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      var text = (el.textContent || '').trim();
      if (!AREA_LABEL_RE.test(text)) continue;
      if (el.tagName === 'A') continue;
      if (typeof el.querySelector === 'function' && el.querySelector('a[href]')) continue;
      if (text.length < bestLen) {
        bestLen = text.length;
        best = el;
      }
    }
    return best;
  }

  function isAreaSelected() {
    var el = getHeaderAreaElement();
    if (!el) return false;
    var text = (el.textContent || '').trim();
    return text.indexOf('未選択') === -1 && AREA_LABEL_RE.test(text);
  }

  /** 既存のクエリを保った上で page-size と page を差し替えたURLを組み立てる */
  function buildTargetUrl() {
    var params = new URLSearchParams(location.search);
    params.set('page-size', String(DESIRED_PAGE_SIZE));
    params.set('page', '1');
    var query = params.toString();
    return location.pathname + (query ? '?' + query : '');
  }

  function isExtensionPlatform() {
    return !!(D.platform && (D.platform.kind === 'extension' || D.platform.isUserScript));
  }

  function signalNavigationLoading() {
    if (D.netStatus && typeof D.netStatus.beginNavigation === 'function') {
      D.netStatus.beginNavigation();
      return;
    }
    try { document.dispatchEvent(new CustomEvent('dbsext:navigation-loading')); } catch (e) {}
  }

  D.vehiclePageSize = {
    DESIRED_PAGE_SIZE: DESIRED_PAGE_SIZE,

    apply: function () {
      if (typeof document === 'undefined' || typeof location === 'undefined') return;
      if (!isExtensionPlatform()) return;   // ブックマークレット版では何もしない
      if (!isVehiclesPage()) return;
      if (triedThisLoad) return;
      if (hasSufficientPageSize()) return;
      if (!isAreaSelected()) return;        // エリアが決まるまで待つ（次の再適用で再確認）

      triedThisLoad = true;
      var target = buildTargetUrl();
      if (D.core && typeof D.core.log === 'function') {
        D.core.log('車両情報を1000件表示で開き直します: ' + target);
      }
      signalNavigationLoading();
      // 履歴を汚さない（戻るボタンで page-size=100 の状態へ戻らせない）
      location.replace(target);
    },

    // テスト用
    _reset: function () { triedThisLoad = false; },
    _hasTriedThisLoad: function () { return triedThisLoad; },
    _hasSufficientPageSize: hasSufficientPageSize,
    _isAreaSelected: isAreaSelected,
    _buildTargetUrl: buildTargetUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/** 配信機能を掲載状態4種・500件表示で初期表示する（拡張版限定）。 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;
  var DESIRED_PAGE_SIZE = 500;
  var DESIRED_STATUSES = ['掲載準備中', '未掲載', '掲載中', '掲載準備完了'];
  var triedThisLoad = false;

  function isTargetPage() {
    return typeof location !== 'undefined' && /^\/notifications\/messages\/?$/.test(location.pathname);
  }

  function isExtensionPlatform() {
    return !!(D.platform && (D.platform.kind === 'extension' || D.platform.isUserScript));
  }

  function currentValues(params, key) {
    return params.getAll(key).slice().sort();
  }

  function hasDefaults() {
    if (typeof location === 'undefined') return true;
    var params = new URLSearchParams(location.search);
    var expected = DESIRED_STATUSES.slice().sort();
    return params.get('page') === '1' && params.get('page-size') === String(DESIRED_PAGE_SIZE) &&
      JSON.stringify(currentValues(params, 'publish-statuses')) === JSON.stringify(expected);
  }

  function buildTargetUrl() {
    var params = new URLSearchParams(location.search);
    params.delete('publish-statuses');
    for (var i = 0; i < DESIRED_STATUSES.length; i++) params.append('publish-statuses', DESIRED_STATUSES[i]);
    params.set('page', '1');
    params.set('page-size', String(DESIRED_PAGE_SIZE));
    return location.pathname + '?' + params.toString();
  }

  function signalNavigationLoading() {
    if (D.netStatus && typeof D.netStatus.beginNavigation === 'function') {
      D.netStatus.beginNavigation();
      return;
    }
    try { document.dispatchEvent(new CustomEvent('dbsext:navigation-loading')); } catch (e) {}
  }

  D.notificationDefaults = {
    DESIRED_PAGE_SIZE: DESIRED_PAGE_SIZE,
    DESIRED_STATUSES: DESIRED_STATUSES.slice(),
    apply: function () {
      if (!isExtensionPlatform() || !isTargetPage() || triedThisLoad || hasDefaults()) return;
      triedThisLoad = true;
      var target = buildTargetUrl();
      if (D.core && typeof D.core.log === 'function') D.core.log('配信機能を既定条件で開き直します: ' + target);
      signalNavigationLoading();
      location.replace(target);
    },
    _reset: function () { triedThisLoad = false; },
    _hasDefaults: hasDefaults,
    _buildTargetUrl: buildTargetUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT アップセル / 案内パネルモジュール
 * 画面右下に Shadow DOM によるパネルを表示する
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  D.upsell = {
    /**
     * パネルを描画（冪等）
     */
    apply: function () {
      if (typeof document === 'undefined' || !document.body) {
        return;
      }

      if (document.querySelector('[data-dbsext-upsell="1"]')) {
        return;
      }

      var host = document.createElement('div');
      host.setAttribute('data-dbsext-upsell', '1');

      var shadow = host.attachShadow({ mode: 'open' });

      var accent = (D.CONFIG && D.CONFIG.ACCENT) ? D.CONFIG.ACCENT : '#0b5cab';
      var accentDark = (D.CONFIG && D.CONFIG.ACCENT_DARK) ? D.CONFIG.ACCENT_DARK : '#083f75';
      var guideUrl = (D.CONFIG && D.CONFIG.GUIDE_URL) ? D.CONFIG.GUIDE_URL : 'https://dontsu87.github.io/DBSgetdata/ext/';
      var version = D.VERSION || '0.1.0';

      var platform = D.platform || {};
      var isEphemeral = (typeof platform.isEphemeral === 'function') ? platform.isEphemeral() : true;
      var kindText = (platform.kind === 'extension') ? '（拡張版）' : '（ブックマークレット版）';

      var style = document.createElement('style');
      style.textContent = [
        ':host {',
        '  position: fixed;',
        '  right: 140px;',
        '  bottom: 12px;',
        '  z-index: 2147483000;',
        '  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;',
        '}',
        '.panel {',
        '  position: relative;',
        '}',
        '.header {',
        '  padding: 8px 14px;',
        '  font-weight: bold;',
        '  cursor: pointer;',
        '  display: inline-flex;',
        '  align-items: center;',
        '  gap: 6px;',
        '  user-select: none;',
        '  background-color: ' + accentDark + ';',
        '  color: #ffffff;',
        '  border-radius: 20px;',
        '  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);',
        '  font-size: 12px;',
        '  line-height: 1.2;',
        '  white-space: nowrap;',
        '  transition: background-color 0.2s;',
        '}',
        '.header:hover {',
        '  background-color: ' + accent + ';',
        '}',
        '.header-title {',
        '  font-size: 12px;',
        '}',
        '.header-toggle {',
        '  font-size: 10px;',
        '  opacity: 0.8;',
        '}',
        '.body {',
        '  position: absolute;',
        '  bottom: calc(100% + 8px);',
        '  right: 0;',
        '  width: 260px;',
        '  background-color: ' + accent + ';',
        '  color: #ffffff;',
        '  border-radius: 8px;',
        '  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);',
        '  padding: 10px 12px;',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 8px;',
        '  font-size: 12px;',
        '  line-height: 1.4;',
        '}',
        '.body.collapsed {',
        '  display: none;',
        '}',
        '.notice {',
        '  font-size: 11px;',
        '  opacity: 0.95;',
        '}',
        '.btn {',
        '  display: block;',
        '  background: #ffffff;',
        '  color: ' + accentDark + ';',
        '  border: none;',
        '  border-radius: 4px;',
        '  padding: 6px 10px;',
        '  font-size: 11px;',
        '  font-weight: bold;',
        '  cursor: pointer;',
        '  text-align: center;',
        '  text-decoration: none;',
        '}',
        '.btn:hover {',
        '  background: #f0f0f0;',
        '}',
        '.link {',
        '  color: #ffffff;',
        '  text-decoration: underline;',
        '  cursor: pointer;',
        '  font-size: 11px;',
        '  text-align: right;',
        '  display: inline-block;',
        '}',
        '.link:hover {',
        '  opacity: 0.8;',
        '}',
        '.store-section {',
        '  border-top: 1px solid rgba(255, 255, 255, 0.2);',
        '  padding-top: 8px;',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 6px;',
        '}',
        '.store-title {',
        '  font-weight: bold;',
        '  font-size: 11px;',
        '}',
        '.store-list {',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 4px;',
        '  max-height: 120px;',
        '  overflow-y: auto;',
        '}',
        '.store-item {',
        '  background: rgba(0, 0, 0, 0.15);',
        '  border-radius: 4px;',
        '  padding: 4px 6px;',
        '  font-size: 10px;',
        '}',
        '.store-item-label {',
        '  font-weight: bold;',
        '}',
        '.store-item-val {',
        '  word-break: break-all;',
        '  opacity: 0.9;',
        '}',
        '.store-item-date {',
        '  font-size: 9px;',
        '  opacity: 0.75;',
        '}',
        '.store-empty {',
        '  font-size: 10px;',
        '  opacity: 0.8;',
        '}',
        '.store-clear-btn {',
        '  background: #ffffff;',
        '  color: #c0392b;',
        '  border: none;',
        '  border-radius: 4px;',
        '  padding: 4px 8px;',
        '  font-size: 10px;',
        '  font-weight: bold;',
        '  cursor: pointer;',
        '  margin-top: 4px;',
        '}',
        '.store-clear-btn:hover {',
        '  background: #f0f0f0;',
        '}'
      ].join('\n');

      shadow.appendChild(style);

      var panel = document.createElement('div');
      panel.className = 'panel';

      // ヘッダ（折りたたみ操作）
      var header = document.createElement('div');
      header.className = 'header';

      var titleSpan = document.createElement('span');
      titleSpan.className = 'header-title';
      titleSpan.textContent = 'DBS 拡張ステータス';

      var toggleSpan = document.createElement('span');
      toggleSpan.className = 'header-toggle';
      // **既定は畳んだ状態。** 右下にピル型で配置し、クリックで上方向へ展開する。
      toggleSpan.textContent = '▲';

      header.appendChild(titleSpan);
      header.appendChild(toggleSpan);
      panel.appendChild(header);

      // パネル本文
      var body = document.createElement('div');
      body.className = 'body';

      // 行1: 拡張適用中 v<VERSION> (形式) または 配信版/保存版/同梱版 (B-2)
      var remoteStatus = (typeof platform.getRemoteStatus === 'function') ? platform.getRemoteStatus() : null;
      var remoteStatusLabel = '';
      if (platform.kind !== 'bookmarklet' && remoteStatus) {
        var sourceText = '不明';
        if (remoteStatus.source === 'remote') {
          sourceText = '配信版';
        } else if (remoteStatus.source === 'saved') {
          sourceText = '保存版';
        } else if (remoteStatus.source === 'fallback') {
          sourceText = '同梱版';
        }
        var verText = remoteStatus.version || version;
        remoteStatusLabel = sourceText + ' ' + verText;
      }

      var row1 = document.createElement('div');
      var channelLabel = (typeof DBSEXT_CHANNEL !== 'undefined' && DBSEXT_CHANNEL.label)
        ? ' [' + DBSEXT_CHANNEL.label + ']'
        : '';
      if (remoteStatusLabel) {
        row1.textContent = '拡張適用中' + channelLabel + ' ' + remoteStatusLabel;
      } else {
        row1.textContent = '拡張適用中' + channelLabel + ' ' + version + kindText;
      }
      body.appendChild(row1);

      if (isEphemeral) {
        // 行2: 再読込注意
        var row2 = document.createElement('div');
        row2.className = 'notice';
        row2.textContent = '画面を再読込したら、もう一度ブックマークを押してください';
        body.appendChild(row2);

        // 行3: Chrome拡張の導入案内ボタン
        var row3 = document.createElement('button');
        row3.className = 'btn';
        row3.type = 'button';
        row3.textContent = '機能充実版（Chrome拡張）の導入はこちら';
        row3.addEventListener('click', function (e) {
          e.stopPropagation();
          if (D.platform && typeof D.platform.openGuide === 'function') {
            D.platform.openGuide(guideUrl);
          }
        });
        body.appendChild(row3);

        // 行4: 更新を確認リンク
        var row4Wrapper = document.createElement('div');
        row4Wrapper.style.textAlign = 'right';
        var row4 = document.createElement('a');
        row4.className = 'link';
        row4.textContent = '更新を確認';
        row4.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          if (D.platform && typeof D.platform.openGuide === 'function') {
            D.platform.openGuide(guideUrl);
          }
        });
        row4Wrapper.appendChild(row4);
        body.appendChild(row4Wrapper);
      }

      // 保存した情報を見る／消す セクション
      var storeSection = document.createElement('div');
      storeSection.className = 'store-section';

      var storeTitle = document.createElement('div');
      storeTitle.className = 'store-title';
      storeTitle.textContent = '保存した情報（キャッシュ）';
      storeSection.appendChild(storeTitle);

      var storeList = document.createElement('div');
      storeList.className = 'store-list';

      function renderStoreList() {
        while (storeList.firstChild) {
          storeList.removeChild(storeList.firstChild); // dbsext:own-ui
        }

        var items = (D.stateStore && typeof D.stateStore.list === 'function') ? D.stateStore.list() : [];
        if (items.length === 0) {
          var empty = document.createElement('div');
          empty.className = 'store-empty';
          empty.textContent = '保存された情報はありません';
          storeList.appendChild(empty);
          return;
        }

        for (var i = 0; i < items.length; i++) {
          var item = items[i];
          var row = document.createElement('div');
          row.className = 'store-item';

          var label = item.feature;
          if (D.stateForms && D.stateForms.DECLARATIONS) {
            for (var d = 0; d < D.stateForms.DECLARATIONS.length; d++) {
              var dec = D.stateForms.DECLARATIONS[d];
              if (dec.feature === item.feature) {
                label = dec.label || item.feature;
                break;
              }
            }
          }

          var labelEl = document.createElement('div');
          labelEl.className = 'store-item-label';
          labelEl.textContent = label + ' [' + item.storage + ']';
          row.appendChild(labelEl);

          var valEl = document.createElement('div');
          valEl.className = 'store-item-val';
          var valText = Array.isArray(item.data) ? item.data.join(', ') : (typeof item.data === 'object' && item.data !== null ? JSON.stringify(item.data) : String(item.data));
          valEl.textContent = '値: ' + valText;
          row.appendChild(valEl);

          if (item.at) {
            var dateEl = document.createElement('div');
            dateEl.className = 'store-item-date';
            var dObj = new Date(item.at);
            dateEl.textContent = '日時: ' + dObj.toLocaleString();
            row.appendChild(dateEl);
          }

          storeList.appendChild(row);
        }

        var clearBtn = document.createElement('button');
        clearBtn.className = 'store-clear-btn';
        clearBtn.type = 'button';
        clearBtn.textContent = 'すべて消す';
        clearBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          if (D.stateStore && typeof D.stateStore.clearAll === 'function') {
            D.stateStore.clearAll();
            renderStoreList();
          }
        });
        storeList.appendChild(clearBtn);
      }

      renderStoreList();
      storeSection.appendChild(storeList);
      body.appendChild(storeSection);

      panel.appendChild(body);

      // 開閉トグル処理（**既定は畳んだ状態**）
      var isFolded = true;
      body.classList.add('collapsed');
      header.addEventListener('click', function () {
        isFolded = !isFolded;
        if (isFolded) {
          body.classList.add('collapsed');
          toggleSpan.textContent = '▲';
        } else {
          body.classList.remove('collapsed');
          toggleSpan.textContent = '▼';
        }
      });

      shadow.appendChild(panel);
      document.body.appendChild(host);
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT エリア・マップURL構築モジュール
 * エリア取得 API 結果からマップアプリのパラメータ付きURLを生成する
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  /**
   * エリアリストから、コードの重複除去済み配列を抽出する（areaCode優先、
   * 無ければ areaName からの逆引き、それも無ければ生の文字列をそのまま使う）。
   * buildMapUrl と hasKnownArea の両方で使う共通ロジック。
   * @param {Array<Object|string>|null} areaList
   * @returns {Array<string>}
   */
  function extractAreaCodes(areaList) {
    var nameToCode = (D.CONFIG && D.CONFIG.NAME_TO_CODE)
      ? D.CONFIG.NAME_TO_CODE
      : { '福井': 'FKI', '小松': 'KMT', '金沢': 'KNZ', '上田千曲広域': 'SNN', '出雲・松江・境港': 'SPS', '敦賀': 'TRG' };

    if (!areaList || !Array.isArray(areaList)) {
      return [];
    }

    var codes = [];
    for (var i = 0; i < areaList.length; i++) {
      var item = areaList[i];
      var code = '';
      if (typeof item === 'string') {
        // 文字列が渡された場合: コードそのものか、名前からコードへ逆引き
        code = nameToCode[item] || item;
      } else if (item && typeof item.areaCode === 'string' && item.areaCode.length > 0) {
        code = item.areaCode;
      } else if (item && typeof item.areaName === 'string') {
        code = nameToCode[item.areaName] || item.areaName;
      }
      if (code && codes.indexOf(code) === -1) {
        codes.push(code);
      }
    }
    return codes;
  }

  // load() の結果をページ内で使い回す（同一セッション中の重複GETを避ける）。
  // ポータルAPIへの繰り返しポーリングをしない方針のため、1ページで1回のみ取得する。
  var loadPromise = null;

  D.areas = {
    /**
     * エリアリストからマップアプリのURLを組み立てる（同期・純粋関数）
     *
     * **空・null・エリア名を1つも取り出せない場合は null を返す。**
     * ここで `?kanriall`（全エリア）へ落とすと、権限を確認できていない状態で
     * 全エリアの車両を表示してしまう。マップアプリのデータは公開バケット由来で
     * サーバ側の権限フィルタが無いため、これは表示範囲の逸脱になる。
     * 呼び出し側は null を受けたら手動選択を必須にすること。
     *
     * @param {Array<Object|string>|null} areaList
     * @returns {string|null} マップアプリのURL。組み立てられない場合は null
     */
    buildMapUrl: function (areaList) {
      var baseUrl = (D.CONFIG && D.CONFIG.MAP_APP_URL)
        ? D.CONFIG.MAP_APP_URL
        : 'https://dbs-rebalance-support.pages.dev/';

      var knownCodes = (D.CONFIG && D.CONFIG.KNOWN_AREA_CODES)
        ? D.CONFIG.KNOWN_AREA_CODES
        : ['FKI', 'KMT', 'KNZ', 'SNN', 'SPS', 'TRG'];

      // コードは3文字のASCIIなので encodeURIComponent 不要 → QRコードがシンプルになる
      var codes = extractAreaCodes(areaList);

      if (codes.length === 0) {
        return null;
      }

      // knownCodes を全件含んでいるかチェック
      var hasAllKnown = true;
      for (var j = 0; j < knownCodes.length; j++) {
        if (codes.indexOf(knownCodes[j]) === -1) {
          hasAllKnown = false;
          break;
        }
      }

      if (hasAllKnown) {
        return baseUrl + '?kanriall';
      }

      // 順序の正規化（knownCodesの並び順に揃える）
      codes.sort(function (a, b) {
        var idxA = knownCodes.indexOf(a);
        var idxB = knownCodes.indexOf(b);
        if (idxA !== -1 && idxB !== -1) return idxA - idxB;
        if (idxA !== -1) return -1;
        if (idxB !== -1) return 1;
        return a.localeCompare(b);
      });

      if (codes.length === 1) {
        return baseUrl + '?area=' + codes[0];
      }

      return baseUrl + '?areas=' + codes.join(',');
    },

    /**
     * ログイン中アカウントが選択できるエリアの中に、バッテリーマップが
     * 対応しているエリア（KNOWN_AREA_CODES）が1つでもあるかを判定する。
     * 起動ボタンの表示可否に使う（対応エリアが1つも無いアカウントには
     * ボタン自体を出さない）。
     * @param {Array<Object|string>|null} areaList
     * @returns {boolean}
     */
    hasKnownArea: function (areaList) {
      var knownCodes = (D.CONFIG && D.CONFIG.KNOWN_AREA_CODES)
        ? D.CONFIG.KNOWN_AREA_CODES
        : ['FKI', 'KMT', 'KNZ', 'SNN', 'SPS', 'TRG'];
      var codes = extractAreaCodes(areaList);
      for (var i = 0; i < codes.length; i++) {
        if (knownCodes.indexOf(codes[i]) !== -1) {
          return true;
        }
      }
      return false;
    },

    /**
     * D.platform.fetchAreas を呼び出し、エリア情報とURLを返す。
     * 同一ページ内での2回目以降の呼び出しは、直前の結果（進行中のPromiseを
     * 含む）をそのまま返す（重複GETを避けるため）。
     * @returns {Promise<{ok: boolean, areas: Array, url: string, error?: string}>}
     */
    load: function () {
      if (loadPromise) {
        return loadPromise;
      }

      // 取得できなかったときに全エリアURLへ落とさない（権限未確認で全件を開かない）
      if (!D.platform || typeof D.platform.fetchAreas !== 'function') {
        loadPromise = Promise.resolve({
          ok: false,
          error: 'D.platform.fetchAreas が利用できません',
          areas: [],
          url: null
        });
        return loadPromise;
      }

      var run = (D.netStatus && D.netStatus.silent) ? D.netStatus.silent : function (f) { return f(); };

      loadPromise = Promise.resolve()
        .then(function () {
          return run(function () {
            return D.platform.fetchAreas();
          });
        })
        .then(function (areas) {
          var areaArray = Array.isArray(areas) ? areas : [];
          return {
            ok: true,
            areas: areaArray,
            url: D.areas.buildMapUrl(areaArray)
          };
        })
        .catch(function (err) {
          var msg = (err && err.message) ? err.message : String(err);
          // 失敗時はキャッシュせず、次回のload()で再取得できるようにする
          loadPromise = null;
          return {
            ok: false,
            error: msg,
            areas: [],
            url: null
          };
        });

      return loadPromise;
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT QRコード生成モジュール
 * 外部通信なしで自前で QR コード (Model 2, Error Correction M, Byte Mode) を生成し、
 * canvas 経由で data:image/png;base64 データURLを返す。
 *
 * QRCode for JavaScript
 * Copyright (c) 2009 Kazuhiko Arase
 * Licensed under the MIT license: http://www.opensource.org/licenses/mit-license.php
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var QRMode = {
    MODE_8BIT_BYTE: 1 << 2
  };

  var QRErrorCorrectLevel = {
    M: 0
  };

  var QRMaskPattern = {
    PATTERN000: 0,
    PATTERN001: 1,
    PATTERN010: 2,
    PATTERN011: 3,
    PATTERN100: 4,
    PATTERN101: 5,
    PATTERN110: 6,
    PATTERN111: 7
  };

  // --- GF(2^8) 定数と計算 ---
  var EXP_TABLE = new Array(256);
  var LOG_TABLE = new Array(256);
  for (var i = 0; i < 8; i++) EXP_TABLE[i] = 1 << i;
  for (var i = 8; i < 256; i++) EXP_TABLE[i] = EXP_TABLE[i - 4] ^ EXP_TABLE[i - 5] ^ EXP_TABLE[i - 6] ^ EXP_TABLE[i - 8];
  for (var i = 0; i < 255; i++) LOG_TABLE[EXP_TABLE[i]] = i;

  var QRMath = {
    glog: function (n) {
      if (n < 1) throw new Error('glog(' + n + ')');
      return LOG_TABLE[n];
    },
    gexp: function (n) {
      while (n < 0) n += 255;
      while (n >= 255) n -= 255;
      return EXP_TABLE[n];
    }
  };

  // --- 多項式演算 ---
  function QRPolynomial(num, shift) {
    var offset = 0;
    while (offset < num.length && num[offset] === 0) offset++;
    this.num = new Array(num.length - offset + shift);
    for (var i = 0; i < num.length - offset; i++) {
      this.num[i] = num[i + offset];
    }
    for (var j = num.length - offset; j < this.num.length; j++) {
      this.num[j] = 0;
    }
  }

  QRPolynomial.prototype = {
    get: function (index) { return this.num[index]; },
    getLength: function () { return this.num.length; },
    multiply: function (e) {
      var num = new Array(this.getLength() + e.getLength() - 1);
      for (var k = 0; k < num.length; k++) num[k] = 0;
      for (var i = 0; i < this.getLength(); i++) {
        for (var j = 0; j < e.getLength(); j++) {
          if (this.get(i) === 0 || e.get(j) === 0) continue;
          num[i + j] ^= QRMath.gexp(QRMath.glog(this.get(i)) + QRMath.glog(e.get(j)));
        }
      }
      return new QRPolynomial(num, 0);
    },
    mod: function (e) {
      if (this.getLength() - e.getLength() < 0) return this;
      var ratio = QRMath.glog(this.get(0)) - QRMath.glog(e.get(0));
      var num = new Array(this.getLength());
      for (var i = 0; i < this.getLength(); i++) num[i] = this.get(i);
      for (var j = 0; j < e.getLength(); j++) {
        if (e.get(j) === 0) continue;
        num[j] ^= QRMath.gexp(QRMath.glog(e.get(j)) + ratio);
      }
      return new QRPolynomial(num, 0).mod(e);
    }
  };

  // --- RSブロック定義（Error Correction M 用 V1~V10） ---
  // 各要素: [RSブロック数, トータルデータコード数, データコード数]
  var RS_BLOCK_TABLE_M = [
    [],
    [1, 26, 16],             // V1
    [1, 44, 28],             // V2
    [1, 70, 44],             // V3
    [2, 50, 32],             // V4
    [2, 67, 43],             // V5
    [4, 43, 27],             // V6
    [4, 49, 31],             // V7
    [2, 60, 38, 2, 61, 39], // V8 (標準規格準拠: 60, 38 / 61, 39)
    [3, 58, 36, 2, 59, 37], // V9
    [4, 69, 43, 1, 70, 44]  // V10
  ];

  function getRSBlocks(typeNumber) {
    var rsArray = RS_BLOCK_TABLE_M[typeNumber];
    if (!rsArray) return [];
    var list = [];
    for (var i = 0; i < rsArray.length; i += 3) {
      var count = rsArray[i];
      var totalCount = rsArray[i + 1];
      var dataCount = rsArray[i + 2];
      for (var j = 0; j < count; j++) {
        list.push({ totalCount: totalCount, dataCount: dataCount });
      }
    }
    return list;
  }

  function getTypeNumberForBytes(dataBytes) {
    for (var v = 1; v <= 10; v++) {
      var rsBlocks = getRSBlocks(v);
      var capacity = 0;
      for (var b = 0; b < rsBlocks.length; b++) {
        capacity += rsBlocks[b].dataCount;
      }
      var headerBits = 4 + (v < 10 ? 8 : 16);
      if (dataBytes.length * 8 + headerBits <= capacity * 8) {
        return v;
      }
    }
    return 0;
  }

  // --- QRユーティリティ ---
  var QRUtil = {
    PATTERN_POSITION_TABLE: [
      [],
      [6, 18],
      [6, 22],
      [6, 26],
      [6, 30],
      [6, 34],
      [6, 22, 38],
      [6, 24, 42],
      [6, 26, 46],
      [6, 28, 50]
    ],
    G15: (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | (1 << 0),
    G18: (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | (1 << 0),
    G15_MASK: (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1),

    getBCHTypeInfo: function (data) {
      var d = data << 10;
      while (QRUtil.getBCHDigit(d) - QRUtil.getBCHDigit(QRUtil.G15) >= 0) {
        d ^= (QRUtil.G15 << (QRUtil.getBCHDigit(d) - QRUtil.getBCHDigit(QRUtil.G15)));
      }
      return ((data << 10) | d) ^ QRUtil.G15_MASK;
    },

    getBCHTypeNumber: function (data) {
      var d = data << 12;
      while (QRUtil.getBCHDigit(d) - QRUtil.getBCHDigit(QRUtil.G18) >= 0) {
        d ^= (QRUtil.G18 << (QRUtil.getBCHDigit(d) - QRUtil.getBCHDigit(QRUtil.G18)));
      }
      return (data << 12) | d;
    },

    getBCHDigit: function (data) {
      var digit = 0;
      while (data !== 0) {
        digit++;
        data >>>= 1;
      }
      return digit;
    },

    getPatternPosition: function (typeNumber) {
      return QRUtil.PATTERN_POSITION_TABLE[typeNumber - 1] || [];
    },

    getMask: function (maskPattern, i, j) {
      switch (maskPattern) {
        case QRMaskPattern.PATTERN000: return (i + j) % 2 === 0;
        case QRMaskPattern.PATTERN001: return i % 2 === 0;
        case QRMaskPattern.PATTERN010: return j % 3 === 0;
        case QRMaskPattern.PATTERN011: return (i + j) % 3 === 0;
        case QRMaskPattern.PATTERN100: return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0;
        case QRMaskPattern.PATTERN101: return (i * j) % 2 + (i * j) % 3 === 0;
        case QRMaskPattern.PATTERN110: return ((i * j) % 2 + (i * j) % 3) % 2 === 0;
        case QRMaskPattern.PATTERN111: return ((i * j) % 3 + (i + j) % 2) % 2 === 0;
        default: throw new Error('bad maskPattern:' + maskPattern);
      }
    },

    getErrorCorrectionPolynomial: function (errorCorrectLength) {
      var a = new QRPolynomial([1], 0);
      for (var i = 0; i < errorCorrectLength; i++) {
        a = a.multiply(new QRPolynomial([1, QRMath.gexp(i)], 0));
      }
      return a;
    },

    getLostPoint: function (qrCode) {
      var moduleCount = qrCode.getModuleCount();
      var lostPoint = 0;

      // LEVEL1: 5個以上の同色連続
      for (var row = 0; row < moduleCount; row++) {
        for (var col = 0; col < moduleCount; col++) {
          var sameCount = 0;
          var dark = qrCode.isDark(row, col);
          for (var r = -1; r <= 1; r++) {
            if (row + r < 0 || moduleCount <= row + r) continue;
            for (var c = -1; c <= 1; c++) {
              if (col + c < 0 || moduleCount <= col + c) continue;
              if (r === 0 && c === 0) continue;
              if (dark === qrCode.isDark(row + r, col + c)) sameCount++;
            }
          }
          if (sameCount > 5) lostPoint += (3 + sameCount - 5);
        }
      }

      // LEVEL2: 2x2同色ブロック
      for (var row2 = 0; row2 < moduleCount - 1; row2++) {
        for (var col2 = 0; col2 < moduleCount - 1; col2++) {
          var count = 0;
          if (qrCode.isDark(row2, col2)) count++;
          if (qrCode.isDark(row2 + 1, col2)) count++;
          if (qrCode.isDark(row2, col2 + 1)) count++;
          if (qrCode.isDark(row2 + 1, col2 + 1)) count++;
          if (count === 0 || count === 4) lostPoint += 3;
        }
      }

      // LEVEL3: 1:1:3:1:1 ファインダ類似パターン
      for (var row3 = 0; row3 < moduleCount; row3++) {
        for (var col3 = 0; col3 < moduleCount - 6; col3++) {
          if (qrCode.isDark(row3, col3) &&
              !qrCode.isDark(row3, col3 + 1) &&
              qrCode.isDark(row3, col3 + 2) &&
              qrCode.isDark(row3, col3 + 3) &&
              qrCode.isDark(row3, col3 + 4) &&
              !qrCode.isDark(row3, col3 + 5) &&
              qrCode.isDark(row3, col3 + 6)) {
            lostPoint += 40;
          }
        }
      }

      for (var col4 = 0; col4 < moduleCount; col4++) {
        for (var row4 = 0; row4 < moduleCount - 6; row4++) {
          if (qrCode.isDark(row4, col4) &&
              !qrCode.isDark(row4 + 1, col4) &&
              qrCode.isDark(row4 + 2, col4) &&
              qrCode.isDark(row4 + 3, col4) &&
              qrCode.isDark(row4 + 4, col4) &&
              !qrCode.isDark(row4 + 5, col4) &&
              qrCode.isDark(row4 + 6, col4)) {
            lostPoint += 40;
          }
        }
      }

      // LEVEL4: 暗モジュール比率ペナルティ
      var darkCount = 0;
      for (var col5 = 0; col5 < moduleCount; col5++) {
        for (var row5 = 0; row5 < moduleCount; row5++) {
          if (qrCode.isDark(row5, col5)) darkCount++;
        }
      }
      var ratio = Math.abs(100 * darkCount / moduleCount / moduleCount - 50) / 5;
      lostPoint += ratio * 10;

      return lostPoint;
    }
  };

  // --- ビットバッファ ---
  function QRBitBuffer() {
    this.buffer = [];
    this.length = 0;
  }
  QRBitBuffer.prototype = {
    put: function (num, length) {
      for (var i = 0; i < length; i++) {
        this.putBit(((num >>> (length - i - 1)) & 1) === 1);
      }
    },
    putBit: function (bit) {
      var bufIndex = Math.floor(this.length / 8);
      if (this.buffer.length <= bufIndex) this.buffer.push(0);
      if (bit) this.buffer[bufIndex] |= (0x80 >>> (this.length % 8));
      this.length++;
    }
  };

  // UTF-8 バイト列変換
  function stringToUtf8Bytes(str) {
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6));
        bytes.push(0x80 | (code & 0x3f));
      } else if (code < 0xd800 || code >= 0xe000) {
        bytes.push(0xe0 | (code >> 12));
        bytes.push(0x80 | ((code >> 6) & 0x3f));
        bytes.push(0x80 | (code & 0x3f));
      } else {
        i++;
        var code2 = str.charCodeAt(i);
        var surrogate = 0x10000 + (((code & 0x33f) << 10) | (code2 & 0x3ff));
        bytes.push(0xf0 | (surrogate >> 18));
        bytes.push(0x80 | ((surrogate >> 12) & 0x3f));
        bytes.push(0x80 | ((surrogate >> 6) & 0x3f));
        bytes.push(0x80 | (surrogate & 0x3f));
      }
    }
    return bytes;
  }

  // --- QRモデル構築クラス ---
  function QRCodeModel(typeNumber, errorCorrectLevel) {
    this.typeNumber = typeNumber;
    this.errorCorrectLevel = errorCorrectLevel;
    this.modules = null;
    this.moduleCount = 0;
    this.dataCache = null;
  }

  QRCodeModel.prototype = {
    getModuleCount: function () {
      return this.moduleCount;
    },
    isDark: function (row, col) {
      if (this.modules && this.modules[row] && this.modules[row][col] !== null) {
        return this.modules[row][col];
      }
      return false;
    },
    make: function (dataBytes) {
      this.makeImpl(false, this.getBestMaskPattern(dataBytes), dataBytes);
    },
    makeImpl: function (test, maskPattern, dataBytes) {
      this.moduleCount = this.typeNumber * 4 + 17;
      this.modules = new Array(this.moduleCount);
      for (var r = 0; r < this.moduleCount; r++) {
        this.modules[r] = new Array(this.moduleCount);
        for (var c = 0; c < this.moduleCount; c++) {
          this.modules[r][c] = null;
        }
      }

      this.setupPositionProbePattern(0, 0);
      this.setupPositionProbePattern(this.moduleCount - 7, 0);
      this.setupPositionProbePattern(0, this.moduleCount - 7);
      this.setupPositionAdjustPattern();
      this.setupTimingPattern();
      this.setupTypeInfo(test, maskPattern);

      if (this.typeNumber >= 7) {
        this.setupTypeNumber(test);
      }

      if (this.dataCache === null) {
        this.dataCache = createData(this.typeNumber, this.errorCorrectLevel, dataBytes);
      }

      this.mapData(this.dataCache, maskPattern);
    },

    setupPositionProbePattern: function (row, col) {
      for (var r = -1; r <= 7; r++) {
        if (row + r <= -1 || this.moduleCount <= row + r) continue;
        for (var c = -1; c <= 7; c++) {
          if (col + c <= -1 || this.moduleCount <= col + c) continue;
          if ((0 <= r && r <= 6 && (c === 0 || c === 6)) ||
              (0 <= c && c <= 6 && (r === 0 || r === 6)) ||
              (2 <= r && r <= 4 && 2 <= c && c <= 4)) {
            this.modules[row + r][col + c] = true;
          } else {
            this.modules[row + r][col + c] = false;
          }
        }
      }
    },

    setupPositionAdjustPattern: function () {
      var pos = QRUtil.getPatternPosition(this.typeNumber);
      for (var i = 0; i < pos.length; i++) {
        for (var j = 0; j < pos.length; j++) {
          var row = pos[i];
          var col = pos[j];
          if (this.modules[row][col] !== null) continue;
          for (var r = -2; r <= 2; r++) {
            for (var c = -2; c <= 2; c++) {
              if (r === -2 || r === 2 || c === -2 || c === 2 || (r === 0 && c === 0)) {
                this.modules[row + r][col + c] = true;
              } else {
                this.modules[row + r][col + c] = false;
              }
            }
          }
        }
      }
    },

    setupTimingPattern: function () {
      for (var r = 8; r < this.moduleCount - 8; r++) {
        if (this.modules[r][6] !== null) continue;
        this.modules[r][6] = (r % 2 === 0);
      }
      for (var c = 8; c < this.moduleCount - 8; c++) {
        if (this.modules[6][c] !== null) continue;
        this.modules[6][c] = (c % 2 === 0);
      }
    },

    setupTypeInfo: function (test, maskPattern) {
      var data = (this.errorCorrectLevel << 3) | maskPattern;
      var bits = QRUtil.getBCHTypeInfo(data);

      // 垂直方向
      for (var i = 0; i < 15; i++) {
        var mod = (!test && ((bits >> i) & 1) === 1);
        if (i < 6) {
          this.modules[i][8] = mod;
        } else if (i < 8) {
          this.modules[i + 1][8] = mod;
        } else {
          this.modules[this.moduleCount - 15 + i][8] = mod;
        }
      }

      // 水平方向
      for (var j = 0; j < 15; j++) {
        var mod2 = (!test && ((bits >> j) & 1) === 1);
        if (j < 8) {
          this.modules[8][this.moduleCount - j - 1] = mod2;
        } else if (j < 9) {
          this.modules[8][15 - j - 1 + 1] = mod2;
        } else {
          this.modules[8][15 - j - 1] = mod2;
        }
      }

      // 固定ダークモジュール (4 * typeNumber + 9 = moduleCount - 8)
      this.modules[this.moduleCount - 8][8] = (!test);
    },

    setupTypeNumber: function (test) {
      var bits = QRUtil.getBCHTypeNumber(this.typeNumber);
      for (var i = 0; i < 18; i++) {
        var mod = (!test && ((bits >> i) & 1) === 1);
        this.modules[Math.floor(i / 3)][i % 3 + this.moduleCount - 8 - 3] = mod;
      }
      for (var j = 0; j < 18; j++) {
        var mod2 = (!test && ((bits >> j) & 1) === 1);
        this.modules[j % 3 + this.moduleCount - 8 - 3][Math.floor(j / 3)] = mod2;
      }
    },

    mapData: function (data, maskPattern) {
      var inc = -1;
      var row = this.moduleCount - 1;
      var bitIndex = 7;
      var byteIndex = 0;

      for (var col = this.moduleCount - 1; col > 0; col -= 2) {
        if (col === 6) col--;
        while (true) {
          for (var c = 0; c < 2; c++) {
            if (this.modules[row][col - c] === null) {
              var dark = false;
              if (byteIndex < data.length) {
                dark = (((data[byteIndex] >>> bitIndex) & 1) === 1);
              }
              var mask = QRUtil.getMask(maskPattern, row, col - c);
              if (mask) dark = !dark;

              this.modules[row][col - c] = dark;
              bitIndex--;
              if (bitIndex === -1) {
                byteIndex++;
                bitIndex = 7;
              }
            }
          }
          row += inc;
          if (row < 0 || this.moduleCount <= row) {
            row -= inc;
            inc = -inc;
            break;
          }
        }
      }
    },

    getBestMaskPattern: function (dataBytes) {
      var minLostPoint = 0;
      var pattern = 0;
      for (var i = 0; i < 8; i++) {
        this.makeImpl(true, i, dataBytes);
        var lostPoint = QRUtil.getLostPoint(this);
        if (i === 0 || minLostPoint > lostPoint) {
          minLostPoint = lostPoint;
          pattern = i;
        }
      }
      return pattern;
    }
  };

  function createData(typeNumber, errorCorrectLevel, dataBytes) {
    var rsBlocks = getRSBlocks(typeNumber);
    var buffer = new QRBitBuffer();

    // 8bit Byte Mode 指示子: 0100
    buffer.put(QRMode.MODE_8BIT_BYTE, 4);
    // 文字数指示子
    var countLength = (typeNumber < 10) ? 8 : 16;
    buffer.put(dataBytes.length, countLength);

    for (var i = 0; i < dataBytes.length; i++) {
      buffer.put(dataBytes[i], 8);
    }

    var totalDataCount = 0;
    for (var j = 0; j < rsBlocks.length; j++) {
      totalDataCount += rsBlocks[j].dataCount;
    }

    if (buffer.length + 4 <= totalDataCount * 8) {
      buffer.put(0, 4);
    }
    while (buffer.length % 8 !== 0) {
      buffer.putBit(false);
    }

    while (true) {
      if (buffer.length >= totalDataCount * 8) break;
      buffer.put(0xec, 8);
      if (buffer.length >= totalDataCount * 8) break;
      buffer.put(0x11, 8);
    }

    // RS パケットの分割および誤り訂正コード生成
    return createBytes(buffer, rsBlocks);
  }

  function createBytes(buffer, rsBlocks) {
    var offset = 0;
    var maxDcCount = 0;
    var maxEcCount = 0;
    var dcdata = new Array(rsBlocks.length);
    var ecdata = new Array(rsBlocks.length);

    for (var r = 0; r < rsBlocks.length; r++) {
      var dcCount = rsBlocks[r].dataCount;
      var ecCount = rsBlocks[r].totalCount - dcCount;

      maxDcCount = Math.max(maxDcCount, dcCount);
      maxEcCount = Math.max(maxEcCount, ecCount);

      dcdata[r] = new Array(dcCount);
      for (var i = 0; i < dcdata[r].length; i++) {
        dcdata[r][i] = 0xff & buffer.buffer[i + offset];
      }
      offset += dcCount;

      var rsPoly = QRUtil.getErrorCorrectionPolynomial(ecCount);
      var rawPoly = new QRPolynomial(dcdata[r], rsPoly.getLength() - 1);
      var modPoly = rawPoly.mod(rsPoly);

      ecdata[r] = new Array(rsPoly.getLength() - 1);
      for (var j = 0; j < ecdata[r].length; j++) {
        var modIndex = j + modPoly.getLength() - ecdata[r].length;
        ecdata[r][j] = (modIndex >= 0) ? modPoly.get(modIndex) : 0;
      }
    }

    var totalCodeCount = 0;
    for (var k = 0; k < rsBlocks.length; k++) {
      totalCodeCount += rsBlocks[k].totalCount;
    }

    var data = new Array(totalCodeCount);
    var index = 0;

    for (var l = 0; l < maxDcCount; l++) {
      for (var m = 0; m < rsBlocks.length; m++) {
        if (l < dcdata[m].length) {
          data[index++] = dcdata[m][l];
        }
      }
    }

    for (var n = 0; n < maxEcCount; n++) {
      for (var p = 0; p < rsBlocks.length; p++) {
        if (n < ecdata[p].length) {
          data[index++] = ecdata[p][n];
        }
      }
    }

    return data;
  }

  // --- D.qr API 実装 ---
  D.qr = {
    /**
     * 指定テキストから生成される QR コードの一辺のモジュール数を返す
     * @param {string} text エンコード対象文字列
     * @returns {number} モジュール数（21, 25, 29...）、失敗時・不正入力時は 0
     */
    moduleCount: function (text) {
      try {
        if (typeof text !== 'string' || text.length === 0) {
          return 0;
        }
        var dataBytes = stringToUtf8Bytes(text);
        var typeNumber = getTypeNumberForBytes(dataBytes);
        if (typeNumber === 0) {
          return 0;
        }
        return typeNumber * 4 + 17;
      } catch (e) {
        return 0;
      }
    },

    /**
     * 指定テキストから QR コードの data:image/png;base64 URL を生成する
     * 規格準拠の4モジュール以上のクワイエットゾーン（余白）を確保し、中央に描画する。
     * @param {string} text エンコード対象文字列
     * @param {number} [sizePx] 生成画像サイズ（px、既定: 160）
     * @returns {string|null} 成功時は data URL、失敗・非対応環境時は null
     */
    toDataUrl: function (text, sizePx) {
      try {
        if (typeof text !== 'string' || text.length === 0) {
          return null;
        }

        var targetSize = (typeof sizePx === 'number' && sizePx > 0) ? sizePx : 160;

        if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
          return null;
        }

        var dataBytes = stringToUtf8Bytes(text);

        // バイト数に応じたタイプナンバー選択（V1~V10）
        var typeNumber = getTypeNumberForBytes(dataBytes);
        if (typeNumber === 0) {
          if (D.core && typeof D.core.log === 'function') {
            D.core.log('QR生成に失敗: データ長が最大容量(V10)を超えています');
          }
          return null;
        }

        var qrModel = new QRCodeModel(typeNumber, QRErrorCorrectLevel.M);
        qrModel.make(dataBytes);

        var canvas = document.createElement('canvas');
        if (!canvas || typeof canvas.getContext !== 'function') {
          return null;
        }

        canvas.width = targetSize;
        canvas.height = targetSize;
        var ctx = canvas.getContext('2d');
        if (!ctx) {
          return null;
        }

        var moduleCount = qrModel.getModuleCount();
        // 規格準拠: 4モジュール以上のクワイエットゾーン（白余白）を確保
        var margin = 4;
        var numModulesWithMargin = moduleCount + margin * 2;
        var cellSize = Math.floor(targetSize / numModulesWithMargin);
        if (cellSize < 1) cellSize = 1;

        // 全体を白で塗りつぶす（クワイエットゾーン含む）
        if (typeof ctx.fillStyle !== 'undefined') {
          ctx.fillStyle = '#FFFFFF';
        }
        if (typeof ctx.fillRect === 'function') {
          ctx.fillRect(0, 0, targetSize, targetSize);
        }

        if (typeof ctx.fillStyle !== 'undefined') {
          ctx.fillStyle = '#000000';
        }

        // 余白を均等に配分して中央にモジュールを配置
        var offset = Math.floor((targetSize - moduleCount * cellSize) / 2);

        for (var r = 0; r < moduleCount; r++) {
          for (var c = 0; c < moduleCount; c++) {
            if (qrModel.isDark(r, c)) {
              if (typeof ctx.fillRect === 'function') {
                ctx.fillRect(offset + c * cellSize, offset + r * cellSize, cellSize, cellSize);
              }
            }
          }
        }

        if (typeof canvas.toDataURL === 'function') {
          var result = canvas.toDataURL('image/png');
          return (typeof result === 'string' && result.length > 0) ? result : null;
        }

        return null;
      } catch (e) {
        if (D.core && typeof D.core.log === 'function') {
          D.core.log('QR生成に失敗: ' + (e && e.message ? e.message : String(e)));
        }
        return null;
      }
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT マップ導線モジュール
 * 左メニューにバッテリーマップ起動ボタンを追加し、画面中央にモーダルパネル（Shadow DOM）を開く
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var currentPanelHost = null;

  // ログイン中アカウントの対象エリア確認の進行状況。
  //   null        … 未確認（次の apply() で確認を開始する）
  //   'pending'   … 確認中（D.areas.load() の完了待ち）
  //   'supported' … 対応エリアあり、または確認不能につき安全側でボタンを出す
  //   'unsupported' … 対応エリアが1つも無いことを確認済み、ボタンを出さない
  var areaCheckState = null;

  function isOriginalViewActive() {
    if (!D.originalView) return false;
    if (typeof D.originalView.isActive === 'function' && D.originalView.isActive()) return true;
    if (typeof D.originalView._isActive === 'function' && D.originalView._isActive()) return true;
    return false;
  }

  function closePanel() {
    if (currentPanelHost && currentPanelHost.parentNode) {
      currentPanelHost.parentNode.removeChild(currentPanelHost); // dbsext:own-ui
    }
    currentPanelHost = null;
  }

  function createLauncherPanel() {
    closePanel();
    if (isOriginalViewActive()) return;

    var host = document.createElement('div');
    host.setAttribute('data-dbsext-launcher-panel', '1');
    currentPanelHost = host;

    var shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;

    // オーバーレイ背景
    var overlay = document.createElement('div');
    overlay.style.position = 'fixed';
    overlay.style.top = '0';
    overlay.style.left = '0';
    overlay.style.width = '100vw';
    overlay.style.height = '100vh';
    overlay.style.backgroundColor = 'rgba(0, 0, 0, 0.5)';
    overlay.style.zIndex = '999999';
    overlay.style.display = 'flex';
    overlay.style.alignItems = 'center';
    overlay.style.justifyContent = 'center';
    overlay.style.boxSizing = 'border-box';
    overlay.style.padding = '16px';

    // モーダルカード
    var card = document.createElement('div');
    card.style.backgroundColor = '#ffffff';
    card.style.borderRadius = '8px';
    card.style.padding = '24px';
    card.style.maxWidth = '480px';
    card.style.width = '100%';
    card.style.boxShadow = '0 10px 25px rgba(0, 0, 0, 0.2)';
    card.style.fontFamily = 'sans-serif';
    card.style.color = '#333333';
    card.style.boxSizing = 'border-box';

    // カードクリックでオーバーレイ閉じるイベントを発火させない
    card.addEventListener('click', function (e) {
      e.stopPropagation();
    });

    // オーバーレイのクリックで閉じる
    overlay.addEventListener('click', function () {
      closePanel();
    });

    // ヘッダー
    var header = document.createElement('div');
    header.style.display = 'flex';
    header.style.justifyContent = 'space-between';
    header.style.alignItems = 'center';
    header.style.marginBottom = '16px';

    var title = document.createElement('h3');
    title.textContent = 'バッテリーマップ';
    title.style.margin = '0';
    title.style.fontSize = '18px';
    title.style.fontWeight = 'bold';
    title.style.color = (D.CONFIG && D.CONFIG.ACCENT) || '#0b5cab';

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.style.background = 'none';
    closeBtn.style.border = 'none';
    closeBtn.style.fontSize = '18px';
    closeBtn.style.cursor = 'pointer';
    closeBtn.style.color = '#666666';
    closeBtn.addEventListener('click', closePanel);

    header.appendChild(title);
    header.appendChild(closeBtn);
    card.appendChild(header);

    // エリア表示セクション
    var areaSection = document.createElement('div');
    areaSection.style.marginBottom = '20px';
    areaSection.style.padding = '12px';
    areaSection.style.backgroundColor = '#f5f7fa';
    areaSection.style.borderRadius = '6px';
    areaSection.style.fontSize = '14px';

    var areaText = document.createElement('div');
    areaText.textContent = 'エリアを判定中…';
    areaSection.appendChild(areaText);

    var manualAreaContainer = document.createElement('div');
    manualAreaContainer.style.marginTop = '10px';
    manualAreaContainer.style.display = 'none';
    areaSection.appendChild(manualAreaContainer);

    card.appendChild(areaSection);

    // 表示タイプ2ボタンセクション（横並び）
    var btnContainer = document.createElement('div');
    btnContainer.style.display = 'flex';
    btnContainer.style.gap = '8px';
    btnContainer.style.marginBottom = '20px';

    var tabBtn = document.createElement('button');
    tabBtn.type = 'button';
    tabBtn.textContent = '別タブで開く';
    styleActionButton(tabBtn);

    var qrBtn = document.createElement('button');
    qrBtn.type = 'button';
    qrBtn.textContent = 'スマホ・タブレットで開く';
    styleActionButton(qrBtn);

    btnContainer.appendChild(tabBtn);
    btnContainer.appendChild(qrBtn);
    card.appendChild(btnContainer);

    // QR表示セクション
    var qrSection = document.createElement('div');
    qrSection.style.display = 'none';
    qrSection.style.textAlign = 'center';
    qrSection.style.padding = '12px';
    qrSection.style.borderTop = '1px solid #eeeeee';

    var qrImg = document.createElement('img');
    qrImg.style.width = '220px';
    qrImg.style.height = '220px';
    qrImg.style.display = 'block';
    qrImg.style.margin = '0 auto 8px auto';
    qrImg.alt = 'QR Code';

    var qrErrorText = document.createElement('div');
    qrErrorText.style.color = '#d9534f';
    qrErrorText.style.fontSize = '13px';
    qrErrorText.style.marginBottom = '8px';
    qrErrorText.style.display = 'none';

    var urlText = document.createElement('div');
    urlText.style.fontSize = '12px';
    urlText.style.color = '#666666';
    urlText.style.wordBreak = 'break-all';

    var urlLink = document.createElement('a');
    urlLink.target = '_blank';
    urlLink.rel = 'noopener noreferrer';
    urlLink.style.color = '#0b5cab';
    urlLink.style.textDecoration = 'underline';
    urlLink.style.wordBreak = 'break-all';
    urlLink.style.display = 'none';

    qrSection.appendChild(qrImg);
    qrSection.appendChild(qrErrorText);
    qrSection.appendChild(urlText);
    qrSection.appendChild(urlLink);
    card.appendChild(qrSection);

    overlay.appendChild(card);
    shadow.appendChild(overlay);

    document.body.appendChild(host);

    // Escape キーでのパネル閉じ
    function onKeyDown(e) {
      if (e.key === 'Escape' || e.keyCode === 27) {
        closePanel();
        window.removeEventListener('keydown', onKeyDown);
      }
    }
    window.addEventListener('keydown', onKeyDown);

    // 現在のターゲットURL保持
    var currentMapUrl = (D.areas && typeof D.areas.buildMapUrl === 'function')
      ? D.areas.buildMapUrl([])
      : ((D.CONFIG && D.CONFIG.MAP_APP_URL) || 'https://dbs-rebalance-support.pages.dev/');

    function updateUrlAndQr(url) {
      currentMapUrl = url;

      // url が null＝表示範囲が確定していない。
      // 権限を確認できていない状態で全エリアを開かせないため、3つのボタンを無効にする。
      var ready = typeof url === 'string' && url.length > 0;
      setActionsEnabled(ready);

      if (!ready) {
        urlText.textContent = 'エリアを選ぶとURLが決まります';
        urlText.style.display = 'block';
        urlLink.style.display = 'none';
        urlLink.removeAttribute('href');
        qrImg.style.display = 'none';
        qrErrorText.textContent = 'エリアを選んでください';
        qrErrorText.style.display = 'block';
        return;
      }

      urlText.style.display = 'none';
      urlLink.href = url;
      urlLink.textContent = url;
      urlLink.style.display = 'inline';

      if (D.qr && typeof D.qr.toDataUrl === 'function') {
        var dataUrl = D.qr.toDataUrl(url, 220);
        if (dataUrl) {
          qrImg.src = dataUrl;
          qrImg.style.display = 'block';
          qrErrorText.style.display = 'none';
        } else {
          qrImg.style.display = 'none';
          qrErrorText.textContent = 'QRコードを生成できませんでした';
          qrErrorText.style.display = 'block';
        }
      } else {
        qrImg.style.display = 'none';
        qrErrorText.textContent = 'QRコードを生成できませんでした';
        qrErrorText.style.display = 'block';
      }
    }

    /** 表示範囲が確定していないあいだ、ボタンを押せなくする */
    function setActionsEnabled(enabled) {
      var buttons = [tabBtn, qrBtn];
      for (var i = 0; i < buttons.length; i++) {
        buttons[i].disabled = !enabled;
        buttons[i].style.opacity = enabled ? '1' : '0.45';
        buttons[i].style.cursor = enabled ? 'pointer' : 'not-allowed';
        buttons[i].title = enabled ? '' : 'エリアを選ぶと押せます';
      }
    }

    /** URLが未確定なら何もしない（権限未確認で全エリアを開かせない） */
    function hasUrl() {
      return typeof currentMapUrl === 'string' && currentMapUrl.length > 0;
    }

    // ボタンのイベントハンドラ
    tabBtn.addEventListener('click', function () {
      if (!hasUrl()) return;
      window.open(currentMapUrl, '_blank', 'noopener,noreferrer');
      closePanel();
    });

    qrBtn.addEventListener('click', function () {
      if (!hasUrl()) return;
      qrSection.style.display = 'block';
    });

    // 非同期でエリア情報をロード
    if (D.areas && typeof D.areas.load === 'function') {
      D.areas.load().then(function (res) {
        if (!currentPanelHost) return; // ロード完了前に閉じた場合

        if (res && res.ok) {
          var targetUrl = res.url || D.areas.buildMapUrl(res.areas);
          if (!targetUrl) {
            // 取得は成功したがエリア名が1つも取れなかった場合も手動選択にする
            showManualAreaSelection();
            return;
          }
          updateUrlAndQr(targetUrl);

          if (targetUrl.indexOf('?kanriall') !== -1) {
            areaText.textContent = '表示範囲: 全エリア';
          } else if (res.areas && res.areas.length > 0) {
            var names = [];
            for (var i = 0; i < res.areas.length; i++) {
              var a = res.areas[i];
              var name = typeof a === 'string' ? a : (a && a.areaName ? a.areaName : '');
              if (name && names.indexOf(name) === -1) {
                names.push(name);
              }
            }
            var codeToName2 = (D.CONFIG && D.CONFIG.AREA_CODE_TO_NAME) ? D.CONFIG.AREA_CODE_TO_NAME : {};
            var displayNames = [];
            for (var ni = 0; ni < names.length; ni++) {
              var cn = codeToName2[names[ni]];
              displayNames.push(cn ? names[ni] + ' ' + cn : names[ni]);
            }
            areaText.textContent = '表示範囲: ' + displayNames.join(', ');
          } else {
            showManualAreaSelection();
          }
        } else {
          showManualAreaSelection();
        }
      }).catch(function () {
        if (currentPanelHost) {
          showManualAreaSelection();
        }
      });
    } else {
      showManualAreaSelection();
    }

    function showManualAreaSelection() {
      areaText.textContent = 'エリアを自動判定できませんでした。手動で選んでください';
      manualAreaContainer.innerHTML = '';
      manualAreaContainer.style.display = 'block';

      var knownCodes = (D.CONFIG && D.CONFIG.KNOWN_AREA_CODES)
        ? D.CONFIG.KNOWN_AREA_CODES
        : ['FKI', 'KMT', 'KNZ', 'SNN', 'SPS', 'TRG'];
      var codeToName = (D.CONFIG && D.CONFIG.AREA_CODE_TO_NAME)
        ? D.CONFIG.AREA_CODE_TO_NAME
        : { FKI: '福井', KMT: '小松', KNZ: '金沢', SNN: '上田千曲広域', SPS: '出雲・松江・境港', TRG: '敦賀' };

      var selectedMap = {};

      var checkboxesDiv = document.createElement('div');
      checkboxesDiv.style.display = 'flex';
      checkboxesDiv.style.flexWrap = 'wrap';
      checkboxesDiv.style.gap = '8px';
      checkboxesDiv.style.marginTop = '8px';

      for (var j = 0; j < knownCodes.length; j++) {
        (function (areaCode) {
          var label = document.createElement('label');
          label.style.fontSize = '13px';
          label.style.cursor = 'pointer';
          label.style.display = 'inline-flex';
          label.style.alignItems = 'center';
          label.style.gap = '4px';

          var chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.value = areaCode;
          chk.addEventListener('change', function () {
            if (chk.checked) {
              selectedMap[areaCode] = true;
            } else {
              delete selectedMap[areaCode];
            }
            var selectedList = [];
            for (var k = 0; k < knownCodes.length; k++) {
              if (selectedMap[knownCodes[k]]) {
                selectedList.push(knownCodes[k]);
              }
            }
            var newUrl = D.areas.buildMapUrl(selectedList);
            updateUrlAndQr(newUrl);
          });

          label.appendChild(chk);
          var displayName = (codeToName[areaCode] || areaCode);
          label.appendChild(document.createTextNode(areaCode + ' ' + displayName));
          checkboxesDiv.appendChild(label);
        })(knownCodes[j]);
      }

      manualAreaContainer.appendChild(checkboxesDiv);
      // 何も選ばれていない状態では URL を確定させない（buildMapUrl([]) は null を返す）。
      // 全エリアへ落とすと、権限未確認のまま全件を開いてしまう。
      updateUrlAndQr(D.areas.buildMapUrl([]));
    }
  }

  function styleActionButton(btn) {
    btn.style.flex = '1';
    btn.style.padding = '8px 12px';
    btn.style.backgroundColor = '#ffffff';
    btn.style.color = (D.CONFIG && D.CONFIG.ACCENT) || '#0b5cab';
    btn.style.border = '1px solid ' + ((D.CONFIG && D.CONFIG.ACCENT) || '#0b5cab');
    btn.style.borderRadius = '4px';
    btn.style.fontSize = '12px';
    btn.style.fontWeight = 'bold';
    btn.style.cursor = 'pointer';
    btn.style.transition = 'all 0.2s ease';

    btn.addEventListener('mouseenter', function () {
      btn.style.backgroundColor = (D.CONFIG && D.CONFIG.ACCENT) || '#0b5cab';
      btn.style.color = '#ffffff';
    });
    btn.addEventListener('mouseleave', function () {
      btn.style.backgroundColor = '#ffffff';
      btn.style.color = (D.CONFIG && D.CONFIG.ACCENT) || '#0b5cab';
    });
  }

  // ---------------------------------------------------------------------------
  // 起動ボタンは **document.body 直下の固定要素** にする
  //
  // 以前は左メニュー（`a[href="/vehicles"]` から辿ったコンテナ）へ appendChild していたが、
  // **表示されないことがある**と現場から報告があった。原因は次のとおり:
  //
  //   - `core.js` の onContentChange に登録されているのは tableWrap / uiTweaks / tableTools
  //     の3つだけで、**mapLauncher は boot() 時の1回しか走らない**
  //   - Vue が左メニューを再描画すると挿入したボタンは消え、**二度と戻らない**
  //
  // 右下の upsell パネルが消えないのは body 直下にあり Vue の管理外だからである。
  // 同じ作りにすれば、ポータルがどう再描画しても影響を受けない。
  // 位置は人間の指定どおり **左下**（右下の upsell と重ならない）。
  // ---------------------------------------------------------------------------

  var LAUNCHER_ATTR = 'data-dbsext-launcher';

  function buildLauncher() {
    var host = document.createElement('div');
    host.setAttribute(LAUNCHER_ATTR, '1');
    host.style.cssText = [
      'position:fixed',
      'left:12px',
      'bottom:12px',
      'z-index:2147483000',
      'width:auto'
    ].join(';');

    var shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : null;
    var root = shadow || host;

    var accent = (D.CONFIG && D.CONFIG.ACCENT) || '#0b5cab';
    var accentDark = (D.CONFIG && D.CONFIG.ACCENT_DARK) || '#083f75';

    if (shadow) {
      var style = document.createElement('style');
      style.textContent = [
        ':host { all: initial; }',
        'button {',
        '  font: bold 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;',
        '  padding: 12px 18px;',
        '  background: ' + accent + ';',
        '  color: #fff;',
        '  border: none;',
        '  border-radius: 8px;',
        '  cursor: pointer;',
        '  box-shadow: 0 4px 14px rgba(0,0,0,.3);',
        '  white-space: nowrap;',
        '}',
        'button:hover { background: ' + accentDark + '; }'
      ].join('\n');
      root.appendChild(style);
    }

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '🔋 バッテリーマップを開く';
    if (!shadow) {
      // Shadow DOM が使えない環境への退避（ポータルCSSの影響を受けうる）
      btn.style.cssText = 'font:bold 14px system-ui;padding:12px 18px;background:' + accent +
        ';color:#fff;border:none;border-radius:8px;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.3)';
    }
    btn.addEventListener('click', function () {
      createLauncherPanel();
    });
    root.appendChild(btn);

    return host;
  }

  function isBatteryLauncherPresent() {
    if (typeof document === 'undefined') return false;
    if (typeof document.querySelector === 'function') {
      if (document.querySelector('[' + LAUNCHER_ATTR + '="1"]')) return true;
    }
    if (typeof document.querySelectorAll === 'function') {
      var all = document.querySelectorAll('[' + LAUNCHER_ATTR + ']');
      for (var i = 0; i < all.length; i++) {
        if (all[i].getAttribute(LAUNCHER_ATTR) === '1') return true;
      }
    }
    return false;
  }

  function cleanupBatteryLauncherUI() {
    closePanel();
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    var all = document.querySelectorAll('[' + LAUNCHER_ATTR + ']');
    for (var i = 0; i < all.length; i++) {
      if (all[i].getAttribute(LAUNCHER_ATTR) === '1' && all[i].parentNode) {
        all[i].parentNode.removeChild(all[i]); // dbsext:own-ui
      }
    }
  }

  function insertLauncherIfAbsent() {
    if (typeof document === 'undefined' || !document.body) return;
    if (isOriginalViewActive()) return;
    if (isBatteryLauncherPresent()) return; // 既出（冪等）
    document.body.appendChild(buildLauncher());
  }

  // ===========================================================================
  // 車両情報履歴: 既存地図の拡大表示（W4）
  // ===========================================================================

  var VEHICLE_HISTORIES_PATH_RE = /^\/vehicles\/VHCL:[A-Za-z0-9:_-]{1,256}\/histories\/?$/;
  var HISTORY_EXPECTED_HEADERS = [
    'イベント発生日時',
    '位置情報',
    'イベント',
    'ユーザ識別番号',
    'ポート名',
    '駐輪台数制限',
    '駐輪台数',
    '返却ポート予約数',
    '駐輪台数上限'
  ];
  var COORD_PATTERN_RE = /^N?\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/;

  var HISTORY_MAP_BTN_ATTR = 'data-dbsext-launcher';
  var HISTORY_MAP_BTN_VALUE = 'history-map';
  var HISTORY_MAP_CLOSE_PANEL_ATTR = 'data-dbsext-launcher-panel';
  var HISTORY_MAP_CLOSE_PANEL_VALUE = 'history-map-close';
  var HISTORY_MAP_EXPANDED_CLASS = 'dbsext-history-map-expanded';

  var activeHistoryMapElement = null;
  var activeHistoryMapCloseHost = null;
  var historyKeydownHandler = null;

  function isVehicleHistoriesPath() {
    if (typeof location === 'undefined' || !location.pathname) return false;
    return VEHICLE_HISTORIES_PATH_RE.test(location.pathname);
  }

  function getTableHeaders(table) {
    if (!table) return [];
    var headerRow = table.querySelector('table.el-table__header tr, thead tr, tr');
    if (!headerRow) return [];
    var ths = headerRow.querySelectorAll('th');
    if (!ths || ths.length === 0) return [];
    var headers = [];
    for (var i = 0; i < ths.length; i++) {
      var th = ths[i];
      if (th.hasAttribute && th.hasAttribute('data-dbsext-user-summary-th')) continue;
      var text = th.getAttribute('data-dbsext-orig-title') || th.textContent || '';
      headers.push(text.trim());
    }
    return headers;
  }

  function findMatchingHistoryTable() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    var tables = document.querySelectorAll('.el-table, table');
    for (var i = 0; i < tables.length; i++) {
      var table = tables[i];
      var headers = getTableHeaders(table);
      if (headers.length === HISTORY_EXPECTED_HEADERS.length) {
        var match = true;
        for (var j = 0; j < HISTORY_EXPECTED_HEADERS.length; j++) {
          if (headers[j] !== HISTORY_EXPECTED_HEADERS[j]) {
            match = false;
            break;
          }
        }
        if (match) return table;
      }
    }
    return null;
  }

  function hasValidCoordinateLink(table) {
    if (!table || typeof table.querySelectorAll !== 'function') return false;
    // 位置情報列は2列目（index 1）
    var rows = table.querySelectorAll('table.el-table__body tbody tr, tbody tr');
    if (!rows || rows.length === 0) return false;

    var validCoordFound = false;
    for (var i = 0; i < rows.length; i++) {
      var cells = rows[i].querySelectorAll('td');
      if (cells.length > 1) {
        var posCell = cells[1];
        var link = posCell.querySelector('a[href]');
        if (link) {
          var text = (link.textContent || '').trim();
          if (COORD_PATTERN_RE.test(text)) {
            validCoordFound = true;
            break;
          }
        }
      }
    }
    return validCoordFound;
  }

  function isElementVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (typeof document !== 'undefined' && document.body) {
      if (typeof document.body.contains === 'function' && !document.body.contains(el)) {
        return false;
      }
    }
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden' || el.style.opacity === '0')) return false;

    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        var style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
      } catch (e) {
        return false;
      }
    }

    // geometry checks: getBoundingClientRect must return finite, positive size, intersecting viewport
    if (typeof el.getBoundingClientRect === 'function') {
      try {
        var rect = el.getBoundingClientRect();
        if (!rect) return false;
        if (!isFinite(rect.width) || !isFinite(rect.height) || !isFinite(rect.top) || !isFinite(rect.bottom) || !isFinite(rect.left) || !isFinite(rect.right)) {
          return false;
        }
        if (rect.width <= 0 || rect.height <= 0) {
          return false;
        }
        var vpWidth = (typeof window !== 'undefined' && window.innerWidth) || (typeof document !== 'undefined' && document.documentElement && document.documentElement.clientWidth) || 0;
        var vpHeight = (typeof window !== 'undefined' && window.innerHeight) || (typeof document !== 'undefined' && document.documentElement && document.documentElement.clientHeight) || 0;
        if (vpWidth > 0 && vpHeight > 0) {
          if (rect.bottom <= 0 || rect.top >= vpHeight || rect.right <= 0 || rect.left >= vpWidth) {
            return false;
          }
        }
      } catch (e) {
        return false;
      }
    }
    if (typeof el.offsetWidth === 'number' && typeof el.offsetHeight === 'number') {
      if (!isFinite(el.offsetWidth) || !isFinite(el.offsetHeight) || el.offsetWidth <= 0 || el.offsetHeight <= 0) {
        return false;
      }
    }

    // 祖先の可視性チェック
    var parent = el.parentElement || el.parentNode;
    while (parent && parent.nodeType === 1) {
      if (parent.style && (parent.style.display === 'none' || parent.style.visibility === 'hidden' || parent.style.opacity === '0')) {
        return false;
      }
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          var pStyle = window.getComputedStyle(parent);
          if (pStyle && (pStyle.display === 'none' || pStyle.visibility === 'hidden' || pStyle.opacity === '0')) {
            return false;
          }
        } catch (e) {
          return false;
        }
      }
      parent = parent.parentElement || parent.parentNode;
    }

    return true;
  }

  function isExplicitMapElement(el) {
    if (!el || el.nodeType !== 1) return false;
    var className = el.className || '';
    if (typeof className !== 'string') {
      className = el.getAttribute ? (el.getAttribute('class') || '') : '';
    }
    if (/\b(?:leaflet-container|map-container|history-map|gis-map|portal-map)\b/i.test(className)) {
      return true;
    }
    if (el.hasAttribute) {
      if (el.hasAttribute('data-map')) return true;
      var role = el.getAttribute('data-role') || el.getAttribute('role');
      if (role && role.toLowerCase() === 'map') return true;
    }
    return false;
  }

  function findUniqueVisibleMapCandidate() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;

    var rawCandidates = [];

    // 1. 明確な地図コンテナ（.leaflet-container 等）
    var containers = document.querySelectorAll('.leaflet-container, .map-container, .history-map, .gis-map, .portal-map, [data-map], [data-role="map"]');
    for (var l = 0; l < containers.length; l++) {
      var c = containers[l];
      if (isExplicitMapElement(c) && rawCandidates.indexOf(c) === -1) {
        rawCandidates.push(c);
      }
    }

    // 2. canvas を含むコンテナ:
    //    明確な地図祖先コンテナ（または自身）が存在する場合のみ候補とする（generic canvas parent は禁止）
    var canvases = document.querySelectorAll('canvas');
    for (var ci = 0; ci < canvases.length; ci++) {
      var canvas = canvases[ci];
      var mapAncestor = null;
      if (canvas.closest) {
        mapAncestor = canvas.closest('.leaflet-container, .map-container, .history-map, .gis-map, .portal-map, [data-map], [data-role="map"]');
      } else {
        var cur = canvas.parentElement;
        while (cur && cur.nodeType === 1) {
          if (isExplicitMapElement(cur)) {
            mapAncestor = cur;
            break;
          }
          cur = cur.parentElement || cur.parentNode;
        }
      }

      if (mapAncestor && isExplicitMapElement(mapAncestor)) {
        if (rawCandidates.indexOf(mapAncestor) === -1) {
          rawCandidates.push(mapAncestor);
        }
      } else if (isExplicitMapElement(canvas)) {
        if (rawCandidates.indexOf(canvas) === -1) {
          rawCandidates.push(canvas);
        }
      }
    }

    // 3. iframe 地図:
    //    明確な地図祖先コンテナが存在するか、iframe 自身が地図コンテナである場合のみ候補とする（generic iframe parent は禁止）
    var iframes = document.querySelectorAll('iframe');
    for (var f = 0; f < iframes.length; f++) {
      var iframe = iframes[f];
      var ifrMapAncestor = null;
      if (iframe.closest) {
        ifrMapAncestor = iframe.closest('.leaflet-container, .map-container, .history-map, .gis-map, .portal-map, [data-map], [data-role="map"]');
      } else {
        var pCur = iframe.parentElement;
        while (pCur && pCur.nodeType === 1) {
          if (isExplicitMapElement(pCur)) {
            ifrMapAncestor = pCur;
            break;
          }
          pCur = pCur.parentElement || pCur.parentNode;
        }
      }

      if (ifrMapAncestor && isExplicitMapElement(ifrMapAncestor)) {
        if (rawCandidates.indexOf(ifrMapAncestor) === -1) {
          rawCandidates.push(ifrMapAncestor);
        }
      } else if (isExplicitMapElement(iframe)) {
        if (rawCandidates.indexOf(iframe) === -1) {
          rawCandidates.push(iframe);
        }
      }
    }

    // 重複除去と可視・正寸法・自前UI除外チェック
    var visibleCandidates = [];
    for (var i = 0; i < rawCandidates.length; i++) {
      var item = rawCandidates[i];
      if (item.closest && (item.closest('[' + HISTORY_MAP_CLOSE_PANEL_ATTR + ']') || item.closest('[' + HISTORY_MAP_BTN_ATTR + ']') || item.closest('[' + LAUNCHER_ATTR + ']'))) {
        continue;
      }
      if (isElementVisible(item)) {
        if (visibleCandidates.indexOf(item) === -1) {
          visibleCandidates.push(item);
        }
      }
    }

    if (visibleCandidates.length === 1) {
      return visibleCandidates[0];
    }
    return null;
  }

  function collapseHistoryMap() {
    if (activeHistoryMapElement) {
      if (activeHistoryMapElement.__dbsextExpandedByLauncher) {
        if (activeHistoryMapElement.classList && typeof activeHistoryMapElement.classList.remove === 'function') {
          activeHistoryMapElement.classList.remove(HISTORY_MAP_EXPANDED_CLASS);
        }
        delete activeHistoryMapElement.__dbsextExpandedByLauncher;
      }
      activeHistoryMapElement = null;
    }

    if (activeHistoryMapCloseHost && activeHistoryMapCloseHost.parentNode) {
      activeHistoryMapCloseHost.parentNode.removeChild(activeHistoryMapCloseHost); // dbsext:own-ui
    }
    activeHistoryMapCloseHost = null;

    if (historyKeydownHandler && typeof window !== 'undefined') {
      window.removeEventListener('keydown', historyKeydownHandler);
      historyKeydownHandler = null;
    }

    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try {
        window.dispatchEvent(new Event('resize'));
      } catch (e) {}
    }
  }

  function cleanupHistoryMapUI() {
    collapseHistoryMap();
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    var existingBtns = document.querySelectorAll('[' + HISTORY_MAP_BTN_ATTR + '="' + HISTORY_MAP_BTN_VALUE + '"]');
    for (var i = 0; i < existingBtns.length; i++) {
      if (existingBtns[i].parentNode) {
        existingBtns[i].parentNode.removeChild(existingBtns[i]); // dbsext:own-ui
      }
    }
  }

  function expandHistoryMap(mapElement) {
    if (isOriginalViewActive()) {
      collapseHistoryMap();
      return;
    }

    // Action-time fail-closed 再検証:
    // 1. exact path チェック
    if (!isVehicleHistoriesPath()) {
      cleanupHistoryMapUI();
      return;
    }

    // 2. 履歴テーブル & 座標リンクチェック
    var table = findMatchingHistoryTable();
    if (!table || !hasValidCoordinateLink(table)) {
      cleanupHistoryMapUI();
      return;
    }

    // 3. 現在の有効な地図候補の再検証（非表示化・寸法変更・DOM切断・複数化を検出）
    var validCandidate = findUniqueVisibleMapCandidate();
    if (!validCandidate) {
      cleanupHistoryMapUI();
      return;
    }

    // 4. mapElement が渡された場合、現在の有効候補と一致しているかチェック
    if (mapElement && mapElement !== validCandidate) {
      cleanupHistoryMapUI();
      return;
    }

    var targetElement = validCandidate;
    collapseHistoryMap();

    activeHistoryMapElement = targetElement;
    var hadClass = false;
    if (targetElement.classList && typeof targetElement.classList.contains === 'function') {
      hadClass = targetElement.classList.contains(HISTORY_MAP_EXPANDED_CLASS);
    }
    if (!hadClass) {
      targetElement.__dbsextExpandedByLauncher = true;
      if (targetElement.classList && typeof targetElement.classList.add === 'function') {
        targetElement.classList.add(HISTORY_MAP_EXPANDED_CLASS);
      }
    } else {
      delete targetElement.__dbsextExpandedByLauncher;
    }

    // 閉じる自前ボタン作成
    var closeHost = document.createElement('div');
    closeHost.setAttribute(HISTORY_MAP_CLOSE_PANEL_ATTR, HISTORY_MAP_CLOSE_PANEL_VALUE);

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'dbsext-history-map-close-btn';
    closeBtn.textContent = '✕ 閉じる (Esc)';
    closeBtn.setAttribute('aria-label', '地図を閉じる');
    closeBtn.addEventListener('click', function () {
      collapseHistoryMap();
    });

    closeHost.appendChild(closeBtn);
    activeHistoryMapCloseHost = closeHost;
    document.body.appendChild(closeHost);

    // Escape キー監視
    historyKeydownHandler = function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) {
        collapseHistoryMap();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', historyKeydownHandler);
    }

    // リサイズイベント発火（LeafletやCanvasの再描画用）
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try {
        window.dispatchEvent(new Event('resize'));
      } catch (e) {}
    }
  }

  function applyVehicleHistoryMap() {
    if (typeof document === 'undefined' || !document.body) return;

    if (isOriginalViewActive()) {
      cleanupHistoryMapUI();
      return;
    }

    // 1. exact path チェック
    if (!isVehicleHistoriesPath()) {
      cleanupHistoryMapUI();
      return;
    }

    // 2. 9列header完全一致チェック
    var table = findMatchingHistoryTable();
    if (!table) {
      cleanupHistoryMapUI();
      return;
    }

    // 3. 位置情報セルの座標linkチェック
    if (!hasValidCoordinateLink(table)) {
      cleanupHistoryMapUI();
      return;
    }

    // 4. visible map候補が一意であることのチェック
    var mapCandidate = findUniqueVisibleMapCandidate();
    if (!mapCandidate) {
      cleanupHistoryMapUI();
      return;
    }

    // 5. 自前ボタンの挿入（冪等）
    var existingBtn = document.querySelector('[' + HISTORY_MAP_BTN_ATTR + '="' + HISTORY_MAP_BTN_VALUE + '"]');
    if (existingBtn) {
      return;
    }

    var btnHost = document.createElement('div');
    btnHost.setAttribute(HISTORY_MAP_BTN_ATTR, HISTORY_MAP_BTN_VALUE);
    btnHost.className = 'dbsext-history-map-btn-host';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dbsext-history-map-btn';
    btn.textContent = '🗺️ 地図を拡大表示';
    btn.addEventListener('click', function () {
      var currentCandidate = findUniqueVisibleMapCandidate();
      if (!currentCandidate || (mapCandidate && mapCandidate !== currentCandidate)) {
        cleanupHistoryMapUI();
        return;
      }
      expandHistoryMap(currentCandidate);
    });

    btnHost.appendChild(btn);

    if (mapCandidate.parentNode) {
      mapCandidate.parentNode.insertBefore(btnHost, mapCandidate);
    } else if (table.parentNode) {
      table.parentNode.insertBefore(btnHost, table);
    } else {
      document.body.appendChild(btnHost);
    }
  }

  function applyBatteryLauncher() {
    if (typeof document === 'undefined' || !document.body) return;

    if (isOriginalViewActive()) {
      cleanupBatteryLauncherUI();
      return;
    }

    if (isBatteryLauncherPresent()) return; // 既出（冪等）

    if (areaCheckState === 'supported') {
      insertLauncherIfAbsent();
      return;
    }
    if (areaCheckState === 'unsupported' || areaCheckState === 'pending') {
      return; // 対象外確定、または前回のapply()で確認開始済み・結果待ち
    }

    // areaCheckState === null: 初回。確認を開始する
    if (!D.areas || typeof D.areas.load !== 'function' || typeof D.areas.hasKnownArea !== 'function') {
      // areasモジュールが無い異常系は、従来どおり表示する
      areaCheckState = 'supported';
      if (!isOriginalViewActive()) {
        insertLauncherIfAbsent();
      }
      return;
    }

    areaCheckState = 'pending';
    D.areas.load().then(function (res) {
      if (res && res.ok && D.areas.hasKnownArea(res.areas)) {
        areaCheckState = 'supported';
        if (!isOriginalViewActive()) {
          insertLauncherIfAbsent();
        }
      } else if (res && res.ok) {
        // 取得は成功したが、対応エリアが1つも無い
        areaCheckState = 'unsupported';
      } else {
        // 取得失敗（セッション切れ等）。安全側として表示する
        areaCheckState = 'supported';
        if (!isOriginalViewActive()) {
          insertLauncherIfAbsent();
        }
      }
    }).catch(function () {
      areaCheckState = 'supported';
      if (!isOriginalViewActive()) {
        insertLauncherIfAbsent();
      }
    });
  }

  // production original-view のトグル連携（バブリングフェーズで同期連携）
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('click', function (e) {
      var target = e.target;
      if (!target) return;
      var isOrigBtn = false;
      if (target.hasAttribute && (target.hasAttribute('data-dbsext-original-view') || target.hasAttribute('data-dbsext-original-view-btn'))) {
        isOrigBtn = true;
      } else if (target.closest && (target.closest('[data-dbsext-original-view]') || target.closest('[data-dbsext-original-view-btn]'))) {
        isOrigBtn = true;
      }
      if (isOrigBtn) {
        if (isOriginalViewActive()) {
          collapseHistoryMap();
          cleanupHistoryMapUI();
          cleanupBatteryLauncherUI();
        }
      }
    }, false);
  }

  D.mapLauncher = {
    _collapseHistoryMap: collapseHistoryMap,
    _expandHistoryMap: expandHistoryMap,
    _applyVehicleHistoryMap: applyVehicleHistoryMap,
    _cleanupHistoryMapUI: cleanupHistoryMapUI,
    _cleanupBatteryLauncherUI: cleanupBatteryLauncherUI,
    _applyBatteryLauncher: applyBatteryLauncher,

    peekShowAll: function () {
      collapseHistoryMap();
      cleanupHistoryMapUI();
      cleanupBatteryLauncherUI();
    },
    peekRestore: function () {
      applyVehicleHistoryMap();
      applyBatteryLauncher();
    },

    /**
     * 起動ボタンを表示する（冪等・reapply対応）。
     *
     * 1. 車両履歴画面（/vehicles/VHCL:.../histories）では既存地図の拡大表示ボタンを出す
     * 2. 左下固定のバッテリーマップ起動ボタンを出す
     */
    apply: function () {
      if (typeof document === 'undefined' || !document.body) return;

      applyVehicleHistoryMap();
      applyBatteryLauncher();
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT ビーコン一覧モジュール
 * エリア内ポート割当済みビーコンの一覧取得、サイドバーの「ビーコン情報」リンク追加、
 * `/beacons` 画面での拡張所有パネル描画とデータ表示を担当する。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var CACHE_TTL_MS = 5 * 60 * 1000; // 5分
  var cacheMap = Object.create(null); // areaId -> { rows, portCount, failedPortCount, timestamp }
  var latestGenerationByArea = Object.create(null);
  var isFetching = false;
  var currentGeneration = 0;
  var activeRequest = null;
  var pendingSidebarNavigation = false;
  var nativePopupState = null;
  var nativeSearchGeneration = 0;

  /**
   * ポータルID（areaId, portId等）の検証
   */
  function isValidPortalId(value) {
    return typeof value === 'string' && value.length >= 1 && value.length <= 256 && /^[A-Za-z0-9:_-]+$/.test(value);
  }

  /**
   * ビーコン種別の日本語変換
   */
  function formatBeaconType(type) {
    if (type === 'BLE_BEACON') return 'BLEビーコン';
    if (type === 'BLE_BEACON_VARIABLE_OUTPUT') return 'BLEビーコン出力可変版';
    if (type === 'WEAK_BEACON') return '微弱ビーコン';
    if (type === 'IOT_BEACON') return 'OMNIビーコン';
    return type || '';
  }

  /**
   * 重複除去: portBeaconId を優先キーとし、無ければ portId + portBeaconUniqueCode
   * Set や Object.create(null) を使用し、衝突を防ぐ長さprefix付きで管理
   */
  function dedupeBeacons(rows) {
    if (!Array.isArray(rows)) return [];
    var seen = Object.create(null);
    var result = [];
    for (var i = 0; i < rows.length; i++) {
      var item = rows[i];
      if (!item) continue;
      var key = null;
      if (item.portBeaconId) {
        var bId = String(item.portBeaconId);
        key = 'id:' + bId.length + ':' + bId;
      } else if (item.portId && item.portBeaconUniqueCode) {
        var pId = String(item.portId);
        var uCode = String(item.portBeaconUniqueCode);
        key = 'fb:' + pId.length + ':' + pId + ':' + uCode.length + ':' + uCode;
      }
      if (!key) {
        result.push(item);
        continue;
      }
      if (!seen[key]) {
        seen[key] = true;
        result.push(item);
      }
    }
    return result;
  }

  /**
   * 並べ替え: ポート識別番号を数値自然順、その後ビーコン識別番号順
   */
  function sortBeacons(rows) {
    return rows.slice().sort(function (a, b) {
      var portA = String(a.portUniqueCode || '');
      var portB = String(b.portUniqueCode || '');
      var cmpPort = portA.localeCompare(portB, undefined, { numeric: true, sensitivity: 'base' });
      if (cmpPort !== 0) return cmpPort;

      var beaconA = String(a.portBeaconUniqueCode || a.portBeaconId || '');
      var beaconB = String(b.portBeaconUniqueCode || b.portBeaconId || '');
      return beaconA.localeCompare(beaconB, undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  /**
   * URLからselected-area-idを取得する（例外安全な検証済みIDのみを返却）
   */
  function getSelectedAreaId() {
    if (typeof location === 'undefined' || !location.search) return null;
    var match = location.search.match(/[?&]selected-area-id=([^&]+)/);
    if (!match) return null;
    try {
      var decoded = decodeURIComponent(match[1]);
      if (isValidPortalId(decoded)) {
        return decoded;
      }
    } catch (e) {
      // 不正な percent encoding など例外時は null
    }
    return null;
  }

  /**
   * パネルがDOMに接続されており、指定areaIdの画面と一致するか検証
   */
  function isPanelConnected(panel, areaId) {
    if (typeof document === 'undefined' || !panel) return false;
    if (typeof panel.isConnected === 'boolean' && !panel.isConnected) return false;
    var root = panel;
    while (root.parentNode) root = root.parentNode;
    if (root !== document) return false;
    return getSelectedAreaId() === areaId;
  }

  /** hrefを読み、ポータル標準のサイドバーリンクを探す。 */
  function findPortalAnchor(pathname) {
    var anchors = document.querySelectorAll('a');
    for (var i = 0; i < anchors.length; i++) {
      if (anchors[i].hasAttribute && anchors[i].hasAttribute('data-dbsext-beacons-link-a')) continue;
      var href = anchors[i].getAttribute('href') || '';
      if (href === pathname || href.indexOf(pathname + '?') === 0) return anchors[i];
    }
    return null;
  }

  /** ポータル標準リンクへ委譲し、Vue Router固有の履歴stateを維持する。 */
  function activateOriginalBeaconAnchor(anchor) {
    if (!anchor || typeof anchor.click !== 'function') return false;
    pendingSidebarNavigation = false;
    global.setTimeout(function () {
      anchor.click();
      global.setTimeout(function () {
        if (D.beacons && typeof D.beacons.apply === 'function') D.beacons.apply();
      }, 0);
    }, 0);
    return true;
  }

  /** ポート情報への標準遷移後、標準ビーコンリンクを1回だけ押す。 */
  function continuePendingSidebarNavigation() {
    if (!pendingSidebarNavigation) return;
    var originalAnchor = findPortalAnchor('/beacons');
    if (originalAnchor) activateOriginalBeaconAnchor(originalAnchor);
  }

  /**
   * 後付けリンクからもポータル標準ルーターだけを使い、ブックマークレットを維持する。
   * 修飾キー付きクリックはブラウザ標準（別タブ等）へ委ねる。
   */
  function bindSidebarNavigation(anchor) {
    if (!anchor || anchor.__dbsextBeaconSpaBound) return;
    anchor.__dbsextBeaconSpaBound = true;

    anchor.addEventListener('click', function (event) {
      if (event && (event.button > 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) {
        return;
      }
      if (event && typeof event.preventDefault === 'function') event.preventDefault();

      if (/^\/beacons(\/|$)/.test(location.pathname)) return;

      var originalAnchor = findPortalAnchor('/beacons');
      if (originalAnchor) {
        activateOriginalBeaconAnchor(originalAnchor);
        return;
      }

      var portAnchor = findPortalAnchor('/ports');
      if (!portAnchor || typeof portAnchor.click !== 'function') return;
      pendingSidebarNavigation = true;
      portAnchor.click();
    });
  }

  /**
   * サイドバーへ「ビーコン情報」リンクを追加・更新
   */
  function injectSidebarMenu() {
    if (typeof document === 'undefined') return;

    var selectedAreaId = getSelectedAreaId();
    var targetHref = '/beacons' + (selectedAreaId ? '?selected-area-id=' + encodeURIComponent(selectedAreaId) : '');
    var isBeaconsPage = /^\/beacons(\/|$)/.test(location.pathname);

    var existing = document.querySelector('[data-dbsext-beacons-link="1"]');

    if (existing) {
      var existingAnchor = existing.querySelector('a') || existing;
      existingAnchor.setAttribute('href', targetHref);
      bindSidebarNavigation(existingAnchor);

      if (isBeaconsPage) {
        existing.classList.add('bg-primary', 'text-white');
        existing.classList.remove('text-primary');
        existingAnchor.classList.add('router-link-active', 'router-link-exact-active');
      } else {
        existing.classList.remove('bg-primary', 'text-white');
        existing.classList.add('text-primary');
        existingAnchor.classList.remove('router-link-active', 'router-link-exact-active');
      }
      continuePendingSidebarNavigation();
      return;
    }

    var portAnchor = document.querySelector('a[href="/ports"], a[href^="/ports?"]');
    if (!portAnchor) return;

    var portItem = (typeof portAnchor.closest === 'function' && portAnchor.closest('.menu > *')) ||
                   portAnchor.parentElement || portAnchor;
    if (!portItem || !portItem.parentNode) return;

    var newItem = portItem.cloneNode(false);
    newItem.setAttribute('data-dbsext-beacons-link', '1');
    if (newItem.removeAttribute) newItem.removeAttribute('id');

    var newAnchor = document.createElement('a');
    newAnchor.setAttribute('data-dbsext-beacons-link-a', '1');
    newAnchor.setAttribute('href', targetHref);
    newAnchor.textContent = 'ビーコン情報';
    bindSidebarNavigation(newAnchor);

    if (portAnchor.className) {
      newAnchor.className = portAnchor.className.replace(/router-link-[^\s]+/g, '').trim();
    }

    if (isBeaconsPage) {
      newItem.classList.add('bg-primary', 'text-white');
      newItem.classList.remove('text-primary');
      newAnchor.classList.add('router-link-active', 'router-link-exact-active');
    } else {
      newItem.classList.remove('bg-primary', 'text-white');
      newItem.classList.add('text-primary');
      newAnchor.classList.remove('router-link-active', 'router-link-exact-active');
    }

    newItem.appendChild(newAnchor);
    portItem.parentNode.insertBefore(newItem, portItem.nextSibling);
    continuePendingSidebarNavigation();
  }

  /**
   * 標準表の直前（新規登録・検索ブロックの後）を優先し、見つからない場合は本文先頭へ戻す。
   */
  function findInsertionPoint() {
    if (typeof document === 'undefined') return null;

    var heading = null;
    var candidates = document.querySelectorAll('p, h1, h2, h3');
    for (var i = 0; i < candidates.length; i++) {
      var txt = (candidates[i].textContent || '').replace(/[\s\u3000]+/g, ' ').trim();
      if (txt === 'ビーコン情報 一覧') {
        heading = candidates[i];
        break;
      }
    }
    if (!heading) return null;

    var portalTable = document.querySelector('.el-table:not([data-dbsext-beacons-table])');
    if (!portalTable) return null;

    // 実画面では標準表が .mb-4 で包まれ、その直前に新規登録・検索ブロックがある。
    // 拡張パネルを .mb-4 の直前へ置けば、新規登録バーを上に残せる。
    var tableSection = portalTable;
    while (tableSection && tableSection !== document.body && tableSection !== document.documentElement) {
      if (tableSection.classList && tableSection.classList.contains('mb-4') && tableSection.parentNode) {
        return { container: tableSection.parentNode, targetSibling: tableSection };
      }
      tableSection = tableSection.parentNode;
    }

    var ancestorsH = [];
    var cur = heading;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      ancestorsH.push(cur);
      cur = cur.parentNode;
    }

    var ancestorsT = [];
    cur = portalTable;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      ancestorsT.push(cur);
      cur = cur.parentNode;
    }

    var mainContainer = null;
    var headingWrapper = null;

    for (var h = 0; h < ancestorsH.length; h++) {
      var nodeH = ancestorsH[h];
      for (var t = 0; t < ancestorsT.length; t++) {
        if (nodeH === ancestorsT[t]) {
          mainContainer = nodeH;
          headingWrapper = (h > 0) ? ancestorsH[h - 1] : heading;
          break;
        }
      }
      if (mainContainer) break;
    }

    if (!mainContainer || mainContainer === document.body || (mainContainer.id && mainContainer.id === '__nuxt')) {
      return null;
    }

    return {
      container: mainContainer,
      targetSibling: headingWrapper ? headingWrapper.nextSibling : null
    };
  }

  var nativeHiddenEls = [];

  function restoreHiddenNativeTable() {
    for (var i = 0; i < nativeHiddenEls.length; i++) {
      var el = nativeHiddenEls[i];
      if (el && el.style && el.__dbsextBeaconHiddenByExt) {
        el.style.display = el.__dbsextBeaconOrigDisplay || '';
        delete el.__dbsextBeaconHiddenByExt;
        delete el.__dbsextBeaconOrigDisplay;
      }
    }
    nativeHiddenEls = [];
  }

  function hideElForNativeTable(el) {
    if (!el || !el.style || el.__dbsextBeaconHiddenByExt) return;
    el.__dbsextBeaconHiddenByExt = true;
    el.__dbsextBeaconOrigDisplay = el.style.display || '';
    el.style.display = 'none';
    nativeHiddenEls.push(el);
  }

  /**
   * 純正のビーコン一覧表（管轄エリア外のビーコンも含めて全件表示される）を
   * 通常時は display:none で隠す。DOM削除はしない。
   * モーダル表示中（dbsext-beacons-native-modal-open）の対象セクションだけは隠さない。
   */
  function setNativeTableHidden(hidden) {
    if (typeof document === 'undefined') return;
    if (!hidden) {
      restoreHiddenNativeTable();
      return;
    }
    var tables = document.querySelectorAll('.el-table:not([data-dbsext-beacons-table])');
    for (var i = 0; i < tables.length; i++) {
      var table = tables[i];
      var section = findNativeTableSection(table);
      var isModalTarget = (section && section.classList && section.classList.contains('dbsext-beacons-native-modal-open')) ||
        (table.classList && table.classList.contains('dbsext-beacons-native-modal-open'));
      if (isModalTarget) {
        if (section && section.__dbsextBeaconHiddenByExt) {
          section.style.display = section.__dbsextBeaconOrigDisplay || '';
          delete section.__dbsextBeaconHiddenByExt;
          delete section.__dbsextBeaconOrigDisplay;
        }
        if (table.__dbsextBeaconHiddenByExt) {
          table.style.display = table.__dbsextBeaconOrigDisplay || '';
          delete table.__dbsextBeaconHiddenByExt;
          delete table.__dbsextBeaconOrigDisplay;
        }
        continue;
      }
      if (section) {
        hideElForNativeTable(section);
      } else {
        hideElForNativeTable(table);
        // .mb-4 外にあるページネーションも隠す
        var sibling = table.nextElementSibling;
        while (sibling) {
          if (sibling.classList && sibling.classList.contains('el-pagination')) {
            hideElForNativeTable(sibling);
            break;
          }
          sibling = sibling.nextElementSibling;
        }
      }
    }
    // すでに別祖先として残っているページネーションがある場合も対象にする
    var pagers = document.querySelectorAll('.el-pagination');
    for (var p = 0; p < pagers.length; p++) {
      var pager = pagers[p];
      if (pager.closest && pager.closest('[data-dbsext-beacons-panel]')) continue;
      if (pager.closest && pager.closest('.dbsext-beacons-native-modal-open')) continue;
      hideElForNativeTable(pager);
    }
  }

  function isOriginalViewActive() {
    return !!(D.originalView && typeof D.originalView.isActive === 'function' && D.originalView.isActive());
  }

  /**
   * `/beacons` 画面に拡張所有パネルを描画・更新
   */
  function renderPanel() {
    if (typeof document === 'undefined') return;
    if (nativePopupState && /^\/beacons(\/|$)/.test(location.pathname) &&
        (!isNodeConnected(nativePopupState.section) || !isNodeConnected(nativePopupState.table))) {
      closeNativeTablePopup();
    }
    if (!/^\/beacons(\/|$)/.test(location.pathname)) {
      closeNativeTablePopup();
      setNativeTableHidden(false);
      var stalePanels = document.querySelectorAll('[data-dbsext-beacons-panel="1"]');
      if (stalePanels.length > 0) {
        currentGeneration++;
        isFetching = false;
        activeRequest = null;
      }
      for (var sp = 0; sp < stalePanels.length; sp++) {
        if (stalePanels[sp].parentNode) {
          stalePanels[sp].parentNode.removeChild(stalePanels[sp]); // dbsext:own-ui
        }
      }
      return;
    }

    var existingPanel = document.querySelector('[data-dbsext-beacons-panel="1"]');
    var selectedAreaId = getSelectedAreaId();

    // Vue が同じURLのまま本文を差し替えると、取得開始時のパネルだけが
    // DOM から外れ、新しいパネルを作り直す場合がある。切断済みパネルの
    // リクエストを現行パネルへ誤って引き継がない。
    if (!existingPanel && activeRequest &&
        !isPanelConnected(activeRequest.panel, activeRequest.areaId)) {
      currentGeneration++;
      isFetching = false;
      activeRequest = null;
    }

    if (existingPanel) {
      var prevArea = existingPanel.getAttribute('data-dbsext-beacons-area');
      var currentAreaAttr = selectedAreaId || '';
      if (prevArea !== currentAreaAttr) {
        existingPanel.__dbsextBeaconAutoArea = null;
        if (selectedAreaId) {
          existingPanel.setAttribute('data-dbsext-beacons-area', selectedAreaId);
        } else {
          existingPanel.removeAttribute('data-dbsext-beacons-area');
        }
        currentGeneration++;
        isFetching = false;
        activeRequest = null;

        var statusDiv = existingPanel.querySelector('[data-dbsext-beacons-status="1"]');
        var tableWrap = existingPanel.querySelector('.dbsext-beacons-table-wrap');
        if (statusDiv) {
          while (statusDiv.firstChild) statusDiv.removeChild(statusDiv.firstChild); // dbsext:own-ui
          statusDiv.textContent = '';
          statusDiv.className = '';
        }
        if (tableWrap) {
          while (tableWrap.firstChild) tableWrap.removeChild(tableWrap.firstChild); // dbsext:own-ui
        }
      }
      updatePanelState(existingPanel, selectedAreaId);
      ensureAutoFetch(existingPanel, selectedAreaId);
      if (!isOriginalViewActive()) {
        setNativeTableHidden(true);
      }
      return;
    }

    var insertion = findInsertionPoint();
    if (!insertion || !insertion.container) return;

    var panel = document.createElement('div');
    panel.setAttribute('data-dbsext-beacons-panel', '1');
    if (selectedAreaId) {
      panel.setAttribute('data-dbsext-beacons-area', selectedAreaId);
    }

    var h2 = document.createElement('h2');
    h2.textContent = 'エリア内ビーコン一覧（拡張）';
    panel.appendChild(h2);

    var actionsDiv = document.createElement('div');
    actionsDiv.className = 'dbsext-beacons-actions';

    var btn = document.createElement('button');
    btn.setAttribute('data-dbsext-beacons-btn', '1');
    btn.className = 'dbsext-btn';
    btn.textContent = '再取得';

    btn.addEventListener('click', function () {
      handleFetchClick(panel);
    });

    actionsDiv.appendChild(btn);
    panel.appendChild(actionsDiv);

    var statusDiv = document.createElement('div');
    statusDiv.setAttribute('data-dbsext-beacons-status', '1');
    panel.appendChild(statusDiv);

    var tableWrap = document.createElement('div');
    tableWrap.className = 'dbsext-beacons-table-wrap';
    // 横スクロールバーの見た目は table-wrap.js が共通で与える
    tableWrap.setAttribute('data-dbsext-table-scroll', '1');
    panel.appendChild(tableWrap);

    if (insertion.targetSibling) {
      insertion.container.insertBefore(panel, insertion.targetSibling);
    } else {
      insertion.container.appendChild(panel);
    }

    updatePanelState(panel, selectedAreaId);
    ensureAutoFetch(panel, selectedAreaId);
    if (!isOriginalViewActive()) {
      setNativeTableHidden(true);
    }
  }

  /**
   * パネルのボタン状態と状態メッセージを更新
   */
  function updatePanelState(panel, selectedAreaId) {
    var btn = panel.querySelector('[data-dbsext-beacons-btn="1"]');
    var statusDiv = panel.querySelector('[data-dbsext-beacons-status="1"]');
    if (!btn || !statusDiv) return;

    var panelIsFetching = !!(isFetching && activeRequest &&
      activeRequest.panel === panel && activeRequest.areaId === selectedAreaId);
    if (panelIsFetching) {
      btn.disabled = true;
      btn.textContent = '取得中...';
      return;
    }

    btn.textContent = '再取得';
    if (!selectedAreaId) {
      btn.disabled = true;
      statusDiv.textContent = 'エリアを選択してください';
      statusDiv.className = 'dbsext-beacons-warn';
    } else {
      btn.disabled = false;
      if (statusDiv.textContent === 'エリアを選択してください') {
        statusDiv.textContent = '';
        statusDiv.className = '';
      }
    }
  }

  /**
   * 一覧取得ボタンのクリックハンドラ
   */
  function handleFetchClick(panel) {
    var selectedAreaId = getSelectedAreaId();
    if (!selectedAreaId || isFetching) return;

    currentGeneration++;
    var gen = currentGeneration;
    latestGenerationByArea[selectedAreaId] = gen;
    activeRequest = { generation: gen, areaId: selectedAreaId, panel: panel };

    var statusDiv = panel.querySelector('[data-dbsext-beacons-status="1"]');
    var tableWrap = panel.querySelector('.dbsext-beacons-table-wrap');

    isFetching = true;
    updatePanelState(panel, selectedAreaId);

    var now = Date.now();
    var cached = cacheMap[selectedAreaId];
    if (cached && (now - cached.timestamp < CACHE_TTL_MS)) {
      isFetching = false;
      activeRequest = null;
      if (gen === currentGeneration && isPanelConnected(panel, selectedAreaId)) {
        renderTableData(panel, cached.rows, cached.portCount, cached.failedPortCount);
        updatePanelState(panel, selectedAreaId);
      }
      return;
    }

    if (!D.platform || typeof D.platform.fetchBeaconsByArea !== 'function') {
      isFetching = false;
      activeRequest = null;
      if (gen === currentGeneration && isPanelConnected(panel, selectedAreaId)) {
        statusDiv.textContent = 'D.platform.fetchBeaconsByArea が利用できません';
        statusDiv.className = 'dbsext-beacons-error';
        updatePanelState(panel, selectedAreaId);
      }
      return;
    }

    D.platform.fetchBeaconsByArea(selectedAreaId)
      .then(function (result) {
        var res = result || { rows: [], portCount: 0, failedPortCount: 0 };
        // A1 → B → A2 の順に開始し、A2 より後で古い A1 が完了しても、
        // A2 の新しいキャッシュを上書きさせない。
        if (latestGenerationByArea[selectedAreaId] === gen) {
          cacheMap[selectedAreaId] = {
            rows: res.rows || [],
            portCount: res.portCount || 0,
            failedPortCount: res.failedPortCount || 0,
            timestamp: Date.now()
          };
        }
        if (activeRequest && activeRequest.generation === gen) {
          isFetching = false;
          activeRequest = null;
        }
        if (gen === currentGeneration && isPanelConnected(panel, selectedAreaId)) {
          renderTableData(panel, res.rows || [], res.portCount || 0, res.failedPortCount || 0);
          updatePanelState(panel, selectedAreaId);
        }
      })
      .catch(function (err) {
        if (activeRequest && activeRequest.generation === gen) {
          isFetching = false;
          activeRequest = null;
        }
        if (gen === currentGeneration && isPanelConnected(panel, selectedAreaId)) {
          var msg = (err && err.message) ? err.message : String(err);
          statusDiv.textContent = 'ビーコン一覧の取得に失敗しました: ' + msg;
          statusDiv.className = 'dbsext-beacons-error';
          if (tableWrap) {
            while (tableWrap.firstChild) tableWrap.removeChild(tableWrap.firstChild); // dbsext:own-ui
          }
          updatePanelState(panel, selectedAreaId);
        }
      });
  }

  /**
   * 取得結果データからテーブル・警告の表示を行う（XSS対策: textContent で挿入）
   */
  function renderTableData(panel, rawRows, portCount, failedPortCount) {
    var statusDiv = panel.querySelector('[data-dbsext-beacons-status="1"]');
    var tableWrap = panel.querySelector('.dbsext-beacons-table-wrap');
    if (!statusDiv || !tableWrap) return;

    // 前回の表示をクリア // dbsext:own-ui
    while (statusDiv.firstChild) {
      statusDiv.removeChild(statusDiv.firstChild); // dbsext:own-ui
    }
    while (tableWrap.firstChild) {
      tableWrap.removeChild(tableWrap.firstChild); // dbsext:own-ui
    }

    if (failedPortCount > 0) {
      statusDiv.textContent = '一部のポート（' + failedPortCount + '件）の取得に失敗しました。';
      statusDiv.className = 'dbsext-beacons-warn';
    } else {
      statusDiv.textContent = '';
      statusDiv.className = '';
    }

    var deduped = dedupeBeacons(rawRows);
    var sorted = sortBeacons(deduped);

    if (sorted.length === 0) {
      if (failedPortCount === 0) {
        statusDiv.textContent = '対象エリア内にポート割当済みビーコンはありません。';
        statusDiv.className = '';
      }
      return;
    }

    var columns = [
      {
        label: 'ビーコン識別番号',
        value: function (item) { return item.portBeaconUniqueCode || item.portBeaconId || ''; },
        render: function (td, item) {
          var code = String(item.portBeaconUniqueCode || item.portBeaconId || '');
          // 10桁の識別番号だけ、ポータル標準検索を開くボタンにする
          if (!/^[A-Za-z0-9]{10}$/.test(code)) {
            td.textContent = code;
            return;
          }
          var codeButton = document.createElement('button');
          codeButton.setAttribute('type', 'button');
          codeButton.className = 'dbsext-cell-link';
          codeButton.textContent = code;
          codeButton.addEventListener('click', function () {
            openNativeBeaconPopup(panel, code);
          });
          td.appendChild(codeButton);
        }
      },
      { label: 'ビーコン種別', value: function (item) { return formatBeaconType(item.beaconType); } },
      { label: 'ポート識別番号', value: function (item) { return item.portUniqueCode || ''; } },
      { label: 'ポート名', value: function (item) { return item.portNameJa || ''; } },
      { label: 'ビーコン電圧', value: function (item) {
        var val = item.portBeaconElectricVoltage;
        return (val !== null && val !== undefined && val !== '') ? String(val) : 'ー';
      } },
      { label: 'ビーコンバッテリー残量[%]', value: function (item) {
        var val = item.batteryRemainingAmount;
        return (val !== null && val !== undefined && val !== '') ? String(val) : 'ー';
      } },
      { label: '最終受信日時', value: function (item) { return item.lastReceivedTs || ''; } }
    ];

    // 描画・並べ替え・絞り込みは custom-table が担う。
    // 以前はここに約110行の自前実装があり、問題申告一覧とほぼ同じものだった
    // （112行中87行が同一。片方だけ直した改修が伝播せず見た目が食い違っていた）。
    //
    // 電圧・バッテリー残量の列は、共通コアの宣言表により
    // **「以上・以下」の数値絞り込み**になる。
    D.customTable.render({
      container: tableWrap,
      rows: sorted,
      columns: columns,
      tableAttrs: { 'data-dbsext-beacons-table': '1' },
      emptyText: '絞り込み条件に一致するビーコンはありません。'
    });
  }

  function ensureAutoFetch(panel, selectedAreaId) {
    if (!panel || !selectedAreaId) return;
    if (panel.__dbsextBeaconAutoArea === selectedAreaId) return;
    panel.__dbsextBeaconAutoArea = selectedAreaId;
    handleFetchClick(panel);
  }

  function isNodeConnected(node) {
    var cur = node;
    while (cur) {
      if (cur === document.body || cur === document.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  function findNativeTableSection(table) {
    var cur = table;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.classList && cur.classList.contains('mb-4')) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  function findNativeResult(code) {
    var tables = document.querySelectorAll('.el-table:not([data-dbsext-beacons-table])');
    for (var i = 0; i < tables.length; i++) {
      var cells = tables[i].querySelectorAll('td');
      for (var c = 0; c < cells.length; c++) {
        if (String(cells[c].textContent || '').trim() === code) {
          var section = findNativeTableSection(tables[i]);
          var row = cells[c];
          while (row && row !== tables[i] && String(row.tagName || '').toUpperCase() !== 'TR') {
            row = row.parentNode;
          }
          if (section) return {
            table: tables[i],
            section: section,
            row: row && String(row.tagName || '').toUpperCase() === 'TR' ? row : null,
            cell: cells[c]
          };
        }
      }
    }
    return null;
  }

  function findNativeSearchControls() {
    var buttons = document.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      if (String(buttons[i].textContent || '').replace(/[\s\u3000]+/g, '').trim() !== '検索') continue;
      var container = buttons[i].parentNode;
      while (container && container !== document.body && container !== document.documentElement) {
        var inputs = container.querySelectorAll ? container.querySelectorAll('input') : [];
        if (inputs.length > 0) {
          var labeledMatch = null;
          var fallbackInput = null;
          for (var j = 0; j < inputs.length; j++) {
            var inp = inputs[j];
            // .el-select 内の combobox（ソート項目・エリア・ブロック・ポート等）は除外
            if (inp.closest && inp.closest('.el-select')) continue;
            if (inp.readOnly) continue;
            var role = inp.getAttribute && inp.getAttribute('role');
            if (role === 'combobox') continue;
            // 「新規登録」アコーディオン内のinputも除外
            var collapseItem = inp.closest && inp.closest('.el-collapse-item');
            if (collapseItem) {
              var collapseHeader = collapseItem.querySelector && collapseItem.querySelector('.el-collapse-item__header');
              if (collapseHeader && String(collapseHeader.textContent || '').indexOf('新規登録') >= 0) continue;
            }
            var labelText = '';
            var formItem = inp.closest && inp.closest('.el-form-item');
            if (formItem && formItem.querySelector) {
              var formLabel = formItem.querySelector('.el-form-item__label');
              if (formLabel) labelText = String(formLabel.textContent || '').trim();
            }
            if (labelText && labelText.indexOf('ビーコン識別番号') >= 0 && labelText.indexOf('半角10桁') < 0) {
              labeledMatch = inp;
              break;
            }
            if (!fallbackInput) fallbackInput = inp;
          }
          var picked = labeledMatch || fallbackInput;
          if (picked) return { input: picked, button: buttons[i] };
        }
        container = container.parentNode;
      }
    }
    return null;
  }

  function setNativeInputValue(input, value) {
    var proto = global.HTMLInputElement && global.HTMLInputElement.prototype;
    var descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function findNativeCancelButton() {
    if (!nativePopupState || !nativePopupState.section) return null;
    var buttons = nativePopupState.section.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      var label = String(buttons[i].textContent || '').replace(/[\s\u3000]+/g, '');
      if (label !== '取消' && label !== 'キャンセル') continue;
      if (buttons[i].disabled || buttons[i].hidden) continue;
      if (typeof buttons[i].getClientRects === 'function' && buttons[i].getClientRects().length === 0) continue;
      if (typeof global.getComputedStyle === 'function') {
        var style = global.getComputedStyle(buttons[i]);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
      }
      return buttons[i];
    }
    return null;
  }

  function cancelNativeEditIfActive() {
    var cancelButton = findNativeCancelButton();
    if (!cancelButton || typeof cancelButton.click !== 'function') return false;
    cancelButton.click();
    return true;
  }

  function closeNativeTablePopup(cancelPending) {
    if (cancelPending !== false) nativeSearchGeneration++;
    if (!nativePopupState) return;
    cancelNativeEditIfActive();
    if (nativePopupState.section && nativePopupState.section.classList) {
      nativePopupState.section.classList.remove('dbsext-beacons-native-modal-open');
    }
    if (nativePopupState.root && nativePopupState.root.parentNode) {
      nativePopupState.root.parentNode.removeChild(nativePopupState.root); // dbsext:own-ui
    }
    nativePopupState = null;
    if (/^\/beacons(\/|$)/.test(location.pathname) && !isOriginalViewActive()) {
      setNativeTableHidden(true);
    }
  }

  function showNativeTablePopup(code, result) {
    closeNativeTablePopup(false);
    // 非表示にしていたセクションをモーダル表示中は一時的に露出させる
    if (result.section && result.section.__dbsextBeaconHiddenByExt) {
      result.section.style.display = result.section.__dbsextBeaconOrigDisplay || '';
      delete result.section.__dbsextBeaconHiddenByExt;
      delete result.section.__dbsextBeaconOrigDisplay;
    }
    if (result.table && result.table.__dbsextBeaconHiddenByExt) {
      result.table.style.display = result.table.__dbsextBeaconOrigDisplay || '';
      delete result.table.__dbsextBeaconHiddenByExt;
      delete result.table.__dbsextBeaconOrigDisplay;
    }
    var root = document.createElement('div');
    root.setAttribute('data-dbsext-beacons-native-modal', '1');

    var backdrop = document.createElement('button');
    backdrop.setAttribute('type', 'button');
    backdrop.className = 'dbsext-beacons-native-backdrop';
    backdrop.setAttribute('aria-label', '標準ビーコン情報を閉じる');
    backdrop.addEventListener('click', function () { closeNativeTablePopup(); });
    root.appendChild(backdrop);

    var header = document.createElement('div');
    header.className = 'dbsext-beacons-native-header';
    var title = document.createElement('strong');
    title.textContent = '標準ビーコン情報: ' + code;
    header.appendChild(title);
    var note = document.createElement('span');
    note.textContent = '編集・削除はポータル標準の操作です。';
    header.appendChild(note);
    var closeButton = document.createElement('button');
    closeButton.setAttribute('type', 'button');
    closeButton.className = 'dbsext-beacons-native-close';
    closeButton.textContent = '閉じる';
    closeButton.addEventListener('click', function () { closeNativeTablePopup(); });
    header.appendChild(closeButton);
    root.appendChild(header);

    document.body.appendChild(root);
    result.section.classList.add('dbsext-beacons-native-modal-open');
    nativePopupState = { root: root, section: result.section, table: result.table, code: code };
  }

  function waitForNativeResult(code, generation, triggerSearch) {
    var beforeResult = findNativeResult(code);
    if (typeof MutationObserver === 'undefined') {
      triggerSearch();
      var immediate = findNativeResult(code);
      return immediate ? Promise.resolve(immediate) :
        Promise.reject(new Error('標準検索結果を確認できませんでした。'));
    }

    var standardTable = document.querySelector('.el-table:not([data-dbsext-beacons-table])');
    var standardSection = standardTable && findNativeTableSection(standardTable);
    var observedRoot = (standardSection && standardSection.parentNode) || document.body;

    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = null;
      var observer = new MutationObserver(function () {
        if (settled) return;
        if (generation !== nativeSearchGeneration) {
          settled = true;
          observer.disconnect();
          clearTimeout(timer);
          reject(new Error('標準検索が取り消されました。'));
          return;
        }
        var result = findNativeResult(code);
        if (!result) return;
        if (beforeResult && result.table === beforeResult.table &&
            result.row === beforeResult.row && result.cell === beforeResult.cell) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        resolve(result);
      });
      // core.js と同じ理由の防御（実機で確認された例外）。
      // ここは Promise の executor 内なので、素通しにすると呼び出し元に
      // 例外ではなく **rejectとして** 伝わる方が自然（呼び出し元は catch している）。
      try {
        observer.observe(observedRoot, { childList: true, subtree: true, characterData: true });
      } catch (e) {
        reject(new Error('標準検索結果の監視を開始できませんでした: ' + (e && e.message ? e.message : e)));
        return;
      }
      timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        observer.disconnect();
        reject(new Error('標準検索結果の表示を8秒以内に確認できませんでした。'));
      }, 8000);

      triggerSearch();
      if (!beforeResult) {
        var immediate = findNativeResult(code);
        if (immediate && !settled) {
          settled = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(immediate);
        }
      }
    });
  }

  function openNativeBeaconPopup(panel, rawCode) {
    var code = String(rawCode || '').trim();
    var statusDiv = panel.querySelector('[data-dbsext-beacons-status]');
    if (!/^[A-Za-z0-9]{10}$/.test(code)) {
      if (statusDiv) {
        statusDiv.textContent = '標準検索に渡せる10桁のビーコン識別番号ではありません。';
        statusDiv.className = 'dbsext-beacons-error';
      }
      return;
    }

    var controls = findNativeSearchControls();
    if (!controls) {
      if (statusDiv) {
        statusDiv.textContent = 'ポータル標準のビーコン検索欄を確認できませんでした。';
        statusDiv.className = 'dbsext-beacons-error';
      }
      return;
    }

    closeNativeTablePopup();
    var generation = ++nativeSearchGeneration;
    setNativeInputValue(controls.input, code);
    waitForNativeResult(code, generation, function () { controls.button.click(); }).then(function (result) {
      if (generation !== nativeSearchGeneration || !/^\/beacons(\/|$)/.test(location.pathname)) return;
      showNativeTablePopup(code, result);
    }).catch(function (err) {
      if (generation !== nativeSearchGeneration || !statusDiv) return;
      statusDiv.textContent = err && err.message ? err.message : '標準検索結果を表示できませんでした。';
      statusDiv.className = 'dbsext-beacons-error';
    });
  }

  D.beacons = {
    apply: function () {
      if (typeof document === 'undefined' || !document.body) return;
      injectSidebarMenu();
      renderPanel();
    },

    peekShowAll: function () {
      if (typeof document === 'undefined') return;
      setNativeTableHidden(false);
    },

    peekRestore: function () {
      if (typeof document === 'undefined') return;
      if (/^\/beacons(\/|$)/.test(location.pathname) && document.querySelector('[data-dbsext-beacons-panel="1"]')) {
        setNativeTableHidden(true);
      }
    },

    // テスト用の内部状態アクセス
    _clearCache: function () {
      cacheMap = Object.create(null);
      latestGenerationByArea = Object.create(null);
      isFetching = false;
      currentGeneration = 0;
      activeRequest = null;
      pendingSidebarNavigation = false;
      nativeHiddenEls = [];
      closeNativeTablePopup();
    },
    _findNativeSearchControls: findNativeSearchControls,
    _getCache: function () {
      return cacheMap;
    },
    _isValidPortalId: isValidPortalId,
    _formatBeaconType: formatBeaconType,
    _dedupeBeacons: dedupeBeacons,
    _sortBeacons: sortBeacons
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 車両個別画面の問題申告一覧モジュール
 *
 * 車両個別画面（`/vehicles/:id`）で純正の問題申告テーブルを非表示にし、
 * 自前の多機能テーブル（並べ替え・絞り込み・部位×事象展開）を表示する。
 *
 * 契約（docs/06-module-contract.md §6）の遵守:
 *   - 読み取り専用（GET /api/vehicles/:id/problems のみ）
 *   - 更新系リクエストは一切発行しない
 *   - setInterval を使わない
 *   - ポータルの既存DOMを削除・移動しない（非表示にするのみ）
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var PANEL_ATTR = 'data-dbsext-vehicle-problems';
  var TABLE_ATTR = 'data-dbsext-vp-table';

  // キャッシュ: vehicleId -> { rows: Array, timestamp: number }
  var cacheMap = {};
  var CACHE_TTL = 30000; // 30秒

  // 重複fetch防止・世代管理
  var currentGeneration = 0;
  var isFetching = false;
  var currentVehicleId = null;

  /**
   * 車両個別画面かどうかの判定
   * パス例: /vehicles/VEHICLE:019053c7-ef57-7975-bebe-08f335b36aa4
   */
  function getVehicleIdFromUrl() {
    if (typeof location === 'undefined') return null;
    var match = /^\/vehicles\/([A-Za-z0-9:_-]+)\/?$/.exec(location.pathname);
    if (!match) return null;
    var id = match[1];
    if (id === 'list' || id === 'search') return null;
    return id;
  }

  /**
   * 純正の「問題申告」セクションのテーブルを探索
   */
  function findOriginalTable() {
    if (typeof document === 'undefined') return null;
    var headers = document.querySelectorAll('h3, .el-collapse-item__header, .section-title, span, div');
    for (var i = 0; i < headers.length; i++) {
      var h = headers[i];
      if ((h.textContent || '').trim() === '問題申告') {
        var container = h.closest('.el-collapse-item') || h.closest('.section') || h.parentElement;
        if (container) {
          var table = container.querySelector('.el-table');
          if (table) return { container: container, table: table, header: h };
        }
      }
    }
    // フォールバック: 画面内のすべての .el-table から探す
    var tables = document.querySelectorAll('.el-table');
    for (var j = 0; j < tables.length; j++) {
      var t = tables[j];
      var ths = t.querySelectorAll('thead th');
      for (var k = 0; k < ths.length; k++) {
        var text = (ths[k].textContent || '').trim();
        if (text === '問題申告日時' || text === '事象' || text === '部位') {
          return { container: t.parentElement, table: t, header: null };
        }
      }
    }
    return null;
  }

  /**
   * 自前テーブルの挿入先を決定
   */
  function findInsertionPoint() {
    var orig = findOriginalTable();
    if (orig && orig.table) {
      var wrapper = orig.table.parentElement;
      while (wrapper && wrapper !== document.body && !(wrapper.classList && wrapper.classList.contains('mb-4'))) {
        wrapper = wrapper.parentElement;
      }
      if (wrapper && wrapper !== document.body && wrapper.parentElement) {
        return { container: wrapper.parentElement, targetSibling: wrapper };
      }
      return { container: orig.table.parentElement, targetSibling: orig.table };
    }
    if (orig && orig.container) {
      return { container: orig.container, targetSibling: null };
    }
    var main = document.querySelector('.main-content, .el-main, #app');
    if (main) {
      return { container: main, targetSibling: null };
    }
    return null;
  }

  /**
   * 純正テーブルを隠す（DOM削除はしない、display:none のみ）
   */
  function hideOriginalTable() {
    var orig = findOriginalTable();
    if (!orig || !orig.table) return false;
    var wrapper = orig.table.parentElement;
    while (wrapper && wrapper !== document.body && !(wrapper.classList && wrapper.classList.contains('mb-4'))) {
      wrapper = wrapper.parentElement;
    }
    if (wrapper && wrapper !== document.body) {
      wrapper.setAttribute(PANEL_ATTR + '-hidden', '1');
      wrapper.style.display = 'none';
    }
    orig.table.setAttribute(PANEL_ATTR + '-hidden', '1');
    return true;
  }

  /**
   * 純正テーブルを再表示（画面離脱時など）
   */
  function showOriginalTable() {
    var hidden = document.querySelectorAll('[' + PANEL_ATTR + '-hidden="1"]');
    for (var i = 0; i < hidden.length; i++) {
      hidden[i].style.display = '';
      hidden[i].removeAttribute(PANEL_ATTR + '-hidden');
    }
  }

  /**
   * パネルが現在も有効か検証
   */
  function isPanelValid(panel, vehicleId) {
    if (!panel || !panel.parentNode) return false;
    if (panel.getAttribute(PANEL_ATTR + '-vid') !== vehicleId) return false;
    return true;
  }

  /**
   * APIから問題申告データを取得
   */
  function fetchProblems(vehicleId, panel, gen) {
    var statusDiv = panel.querySelector('[' + PANEL_ATTR + '-status]');

    // キャッシュチェック
    var cached = cacheMap[vehicleId];
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) {
      renderTable(panel, cached.rows);
      return;
    }

    if (isFetching && currentVehicleId === vehicleId) {
      return;
    }

    isFetching = true;
    currentVehicleId = vehicleId;

    if (statusDiv) {
      statusDiv.textContent = '問題申告データを読み込み中...';
      statusDiv.className = 'dbsext-vp-status';
    }

    // APIから取得
    var url = '/api/vehicles/' + vehicleId + '/problems';
    fetch(url, { credentials: 'include' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (items) {
        if (!Array.isArray(items)) items = [];
        // problemOccurrences を展開してフラットな行配列にする
        var rows = [];
        for (var i = 0; i < items.length; i++) {
          var item = items[i];
          var occs = item.problemOccurrences || [];
          for (var j = 0; j < occs.length; j++) {
            rows.push({
              problemReportTs: item.problemReportTs || '',
              userUniqueCode: item.userUniqueCode || '',
              importanceCategory: occs[j].importanceCategory || '',
              partNameJa: occs[j].partNameJa || '',
              partCode: occs[j].partCode || '',
              occurrenceNameJa: occs[j].occurrenceNameJa || '',
              occurrenceCode: occs[j].occurrenceCode || '',
              collectionStatus: item.collectionStatus || '',
              collectionCompleteExecutionTs: item.collectionCompleteExecutionTs || ''
            });
          }
        }

        cacheMap[vehicleId] = { rows: rows, timestamp: Date.now() };

        if (gen === currentGeneration && isPanelValid(panel, vehicleId)) {
          isFetching = false;
          currentVehicleId = null;
          renderTable(panel, rows);
        } else {
          isFetching = false;
          currentVehicleId = null;
        }
      })
      .catch(function (err) {
        if (gen === currentGeneration && isPanelValid(panel, vehicleId)) {
          isFetching = false;
          currentVehicleId = null;
          if (statusDiv) {
            statusDiv.textContent = '問題申告の取得に失敗しました: ' + (err && err.message ? err.message : String(err));
            statusDiv.className = 'dbsext-vp-error';
          }
        } else {
          isFetching = false;
          currentVehicleId = null;
        }
      });
  }

  /**
   * テーブルを描画
   */
  function renderTable(panel, rows) {
    var statusDiv = panel.querySelector('[' + PANEL_ATTR + '-status]');
    var tableWrap = panel.querySelector('[' + PANEL_ATTR + '-wrap]');
    if (!tableWrap) return;

    // 前回の表示をクリア
    while (tableWrap.firstChild) tableWrap.removeChild(tableWrap.firstChild); // dbsext:own-ui

    if (!rows || rows.length === 0) {
      if (statusDiv) {
        statusDiv.textContent = 'この車両の問題申告はありません。';
        statusDiv.className = 'dbsext-vp-status';
      }
      return;
    }

    if (statusDiv) {
      statusDiv.textContent = '全 ' + rows.length + ' 件（部位×事象を展開）';
      statusDiv.className = 'dbsext-vp-status';
    }

    var areaId = (D.userSummary && typeof D.userSummary.getSelectedAreaId === 'function')
      ? D.userSummary.getSelectedAreaId()
      : null;

    var codesToPreload = [];
    for (var p = 0; p < rows.length; p++) {
      var c = (rows[p].userUniqueCode || '').trim();
      if (c && c !== '-' && codesToPreload.indexOf(c) === -1) {
        codesToPreload.push(c);
      }
    }

    var columns = [
      { label: '問題申告日時',    value: function (r) { return r.problemReportTs; } },
      {
        label: 'ユーザ識別番号',
        value: function (r) { return r.userUniqueCode; },
        render: function (td, r) {
          var code = (r.userUniqueCode || '').trim();
          if (!code || code === '-') {
            td.textContent = '-';
            return;
          }
          td.textContent = code;

          var applyLink = function (summary) {
            if (!(td.parentNode || td.parentElement)) return;
            while (td.firstChild) td.removeChild(td.firstChild); // dbsext:own-ui
            if (summary && summary.userKind) {
              var buildUrlFn = (D.userSummary && typeof D.userSummary.buildUserDetailUrl === 'function')
                ? D.userSummary.buildUserDetailUrl
                : null;
              var href = buildUrlFn ? buildUrlFn(summary.userKind, code, areaId) : null;
              if (href) {
                var a = document.createElement('a');
                a.setAttribute('href', href);
                a.setAttribute('target', '_blank');
                a.setAttribute('rel', 'noopener noreferrer');
                a.textContent = code;
                a.className = 'dbsext-cell-link';
                a.title = 'ユーザー詳細を別タブで開きます';
                td.appendChild(a);
                return;
              }
            }
            td.textContent = code;
          };

          if (D.userSummary) {
            var cache = (typeof D.userSummary._getCacheMap === 'function') ? D.userSummary._getCacheMap()[code] : null;
            if (cache && cache.userKind && (!cache.expiry || Date.now() <= cache.expiry)) {
              applyLink(cache);
            } else {
              D.userSummary.requestSummaries([code], function (resCode, summary) {
                if (resCode === code) {
                  applyLink(summary);
                }
              });
            }
          }
        }
      },
      {
        label: '会員区分',
        value: function (r) { return r._summaryKindName || '-'; },
        render: function (td, r) {
          var code = (r.userUniqueCode || '').trim();
          if (!code || code === '-') {
            td.textContent = '-';
            return;
          }
          td.textContent = '-';

          var applyKind = function (summary) {
            if (!(td.parentNode || td.parentElement)) return;
            if (summary && summary.userKind) {
              var kindName = (D.userSummary && typeof D.userSummary.getUserKindDisplayName === 'function')
                ? D.userSummary.getUserKindDisplayName(summary.userKind)
                : summary.userKind;
              r._summaryKindName = kindName;
              td.textContent = kindName || '-';
            } else {
              td.textContent = '-';
            }
          };

          if (D.userSummary) {
            var cache = (typeof D.userSummary._getCacheMap === 'function') ? D.userSummary._getCacheMap()[code] : null;
            if (cache && cache.userKind && (!cache.expiry || Date.now() <= cache.expiry)) {
              applyKind(cache);
            } else {
              D.userSummary.requestSummaries([code], function (resCode, summary) {
                if (resCode === code) {
                  applyKind(summary);
                }
              });
            }
          }
        }
      },
      {
        label: 'ユーザーID',
        value: function (r) { return r._summaryUserId || '-'; },
        render: function (td, r) {
          var code = (r.userUniqueCode || '').trim();
          if (!code || code === '-') {
            td.textContent = '-';
            return;
          }
          td.textContent = '-';

          var applyId = function (summary) {
            if (!(td.parentNode || td.parentElement)) return;
            if (summary && summary.userId) {
              r._summaryUserId = summary.userId;
              td.textContent = summary.userId;
            } else {
              td.textContent = '-';
            }
          };

          if (D.userSummary) {
            var cache = (typeof D.userSummary._getCacheMap === 'function') ? D.userSummary._getCacheMap()[code] : null;
            if (cache && cache.userKind && (!cache.expiry || Date.now() <= cache.expiry)) {
              applyId(cache);
            } else {
              D.userSummary.requestSummaries([code], function (resCode, summary) {
                if (resCode === code) {
                  applyId(summary);
                }
              });
            }
          }
        }
      },
      { label: '重要度',          value: function (r) { return r.importanceCategory; } },
      { label: '部位',            value: function (r) { return r.partNameJa; } },
      { label: '事象',            value: function (r) { return r.occurrenceNameJa; } },
      { label: '回収状況',        value: function (r) { return r.collectionStatus; } },
      { label: '回収完了日時',    value: function (r) { return r.collectionCompleteExecutionTs; } }
    ];

    if (D.userSummary && codesToPreload.length > 0) {
      D.userSummary.requestSummaries(codesToPreload);
    }

    // 描画・並べ替え・絞り込みは custom-table が担う。
    // 以前はここに約110行の自前実装があり、ビーコン一覧とほぼ同じものだった。
    D.customTable.render({
      container: tableWrap,
      rows: rows,
      columns: columns,
      // 初期表示は「最新申告日時」が先頭になるよう降順にする。
      // ヘッダをクリックした場合は custom-table 側の通常のトグルへ戻る。
      initialSort: { columnIndex: 0, direction: 'desc' },
      tableAttrs: (function () { var a = {}; a[TABLE_ATTR] = '1'; return a; })(),
      emptyText: '絞り込み条件に一致する申告はありません。'
    });
  }

  /**
   * 自前パネルを構築
   */
  function buildPanel(vehicleId) {
    if (typeof document === 'undefined') return null;

    var existing = document.querySelector('[' + PANEL_ATTR + '="1"]');
    if (existing) {
      // 車両が変わったら破棄して作り直す
      if (existing.getAttribute(PANEL_ATTR + '-vid') !== vehicleId) {
        if (existing.parentNode) existing.parentNode.removeChild(existing); // dbsext:own-ui
        currentGeneration++;
        isFetching = false;
        currentVehicleId = null;
      } else {
        return existing;
      }
    }

    var insertion = findInsertionPoint();
    if (!insertion || !insertion.container) return null;

    var panel = document.createElement('div');
    panel.setAttribute(PANEL_ATTR, '1');
    panel.setAttribute(PANEL_ATTR + '-vid', vehicleId);

    var header = document.createElement('div');
    header.className = 'dbsext-vp-header';

    var h2 = document.createElement('h3');
    h2.textContent = '問題申告一覧（拡張）';
    header.appendChild(h2);

    var statusDiv = document.createElement('div');
    statusDiv.setAttribute(PANEL_ATTR + '-status', '1');
    header.appendChild(statusDiv);

    panel.appendChild(header);

    var tableWrap = document.createElement('div');
    tableWrap.setAttribute(PANEL_ATTR + '-wrap', '1');
    tableWrap.className = 'dbsext-vp-table-wrap';
    // 横スクロールバーの見た目は table-wrap.js が共通で与える
    tableWrap.setAttribute('data-dbsext-table-scroll', '1');
    panel.appendChild(tableWrap);

    if (insertion.targetSibling) {
      insertion.container.insertBefore(panel, insertion.targetSibling);
    } else {
      insertion.container.appendChild(panel);
    }

    return panel;
  }

  /**
   * 画面離脱時の後片付け
   */
  function teardown() {
    showOriginalTable();
    var panel = document.querySelector('[' + PANEL_ATTR + '="1"]');
    if (panel && panel.parentNode) {
      panel.parentNode.removeChild(panel); // dbsext:own-ui
    }
    currentGeneration++;
    isFetching = false;
    currentVehicleId = null;
  }

  D.vehicleProblems = {
    apply: function () {
      if (typeof document === 'undefined' || !document.body) return;

      var vehicleId = getVehicleIdFromUrl();
      if (!vehicleId) {
        teardown();
        return;
      }

      var orig = findOriginalTable();
      if (!orig) {
        // 純正テーブルがまだ描画されていない場合は待つ
        return;
      }

      hideOriginalTable();

      var panel = buildPanel(vehicleId);
      if (!panel) return;

      fetchProblems(vehicleId, panel, currentGeneration);
    },

    peekShowAll: function () {
      showOriginalTable();
    },

    peekRestore: function () {
      if (getVehicleIdFromUrl()) hideOriginalTable();
    },

    // テスト用の内部状態アクセス
    _getVehicleIdFromUrl: getVehicleIdFromUrl,
    _findProblemTable: findOriginalTable,
    _getCache: function () { return cacheMap; },
    _clearCache: function () { cacheMap = {}; },
    _resetForTest: function () {
      cacheMap = {};
      currentGeneration = 0;
      isFetching = false;
      currentVehicleId = null;
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/** ポート詳細画面に、現在の更新予約を読み取り専用で表示する。 */
(function (global) {
  'use strict';
  var D = global.DBSEXT = global.DBSEXT || {};
  var PANEL_ATTR = 'data-port-bookings-extension';
  var MODAL_ATTR = 'data-port-bookings-modal';
  var STYLE_ATTR = 'data-port-bookings-extension-style';
  var STATUS_URL = 'https://pub-1c068f2df9ab42a0b9dcc5d112078269.r2.dev/port_booking_status.json';
  var activePortId = null;
  var cachedPortId = null;
  var cachedRows = null;
  var fetching = false;
  var generation = 0;

  function getPortIdFromUrl() {
    if (typeof location === 'undefined') return null;
    var match = /^\/ports\/(PORT:[A-Za-z0-9:_-]{1,256})\/?$/.exec(location.pathname || '');
    return match ? match[1] : null;
  }

  function normalizeBookings(value) {
    if (!Array.isArray(value)) return null;
    var rows = [];
    for (var i = 0; i < value.length; i++) {
      var item = value[i];
      if (!item || typeof item !== 'object' ||
          typeof item.updateReflectionDateTime !== 'string' ||
          typeof item.serviceState !== 'string' ||
          typeof item.publishFlag !== 'boolean' ||
          typeof item.parkingQuantityLimitationFlag !== 'boolean') return null;
      rows.push({
        updateReflectionDateTime: item.updateReflectionDateTime,
        serviceState: item.serviceState,
        publishFlag: item.publishFlag,
        parkingQuantityLimitationFlag: item.parkingQuantityLimitationFlag,
        parkingQuantityLimit: item.parkingQuantityLimit,
        reflectionStatus: 'reflected'
      });
    }
    rows.sort(function (a, b) { return a.updateReflectionDateTime.localeCompare(b.updateReflectionDateTime); });
    return rows;
  }

  function publicPortKey(portId) {
    if (!global.crypto || !global.crypto.subtle || typeof global.TextEncoder !== 'function') return Promise.resolve(null);
    return global.crypto.subtle.digest('SHA-256', new global.TextEncoder().encode(portId)).then(function (buffer) {
      return Array.prototype.map.call(new Uint8Array(buffer), function (value) {
        return value.toString(16).padStart(2, '0');
      }).join('').slice(0, 24);
    });
  }

  function normalizeSchedule(value, portKey) {
    if (!value || !Array.isArray(value.ports) || !portKey) return [];
    var port = value.ports.find(function (item) { return item && item.port_key === portKey; });
    if (!port || !Array.isArray(port.schedule)) return [];
    return port.schedule.map(function (item) {
      return {
        updateReflectionDateTime: item.update_reflection_datetime,
        serviceState: item.service_state,
        publishFlag: item.publish_flag,
        parkingQuantityLimitationFlag: item.parking_quantity_limitation_flag,
        parkingQuantityLimit: item.parking_quantity_limit,
        reflectionStatus: item.reflection_status
      };
    }).filter(function (item) {
      return typeof item.updateReflectionDateTime === 'string' && new Date(item.updateReflectionDateTime).getTime() > Date.now();
    });
  }

  function sameBooking(a, b) {
    return a.updateReflectionDateTime === b.updateReflectionDateTime &&
      a.serviceState === b.serviceState && a.publishFlag === b.publishFlag &&
      a.parkingQuantityLimitationFlag === b.parkingQuantityLimitationFlag &&
      (!a.parkingQuantityLimitationFlag || a.parkingQuantityLimit === b.parkingQuantityLimit);
  }

  function mergeSchedule(planned, actual) {
    if (!planned.length) return actual;
    var rows = planned.map(function (item, index) {
      var atTime = actual.find(function (row) { return row.updateReflectionDateTime === item.updateReflectionDateTime; });
      return Object.assign({}, item, {
        reflectionStatus: atTime ? (sameBooking(item, atTime) ? 'reflected' : 'mismatch') : (index < 2 ? 'missing' : 'queued')
      });
    });
    actual.forEach(function (item) {
      if (!planned.some(function (row) { return row.updateReflectionDateTime === item.updateReflectionDateTime; })) {
        rows.push(Object.assign({}, item, { reflectionStatus: 'unplanned' }));
      }
    });
    rows.sort(function (a, b) { return a.updateReflectionDateTime.localeCompare(b.updateReflectionDateTime); });
    return rows;
  }

  function statusLabel(value) {
    return ({ reflected: '予約一致（反映済み）', queued: '登録待ち', missing: '未反映', mismatch: '不一致', unplanned: '計画外' })[value] || '—';
  }

  function removePanel() {
    if (typeof document === 'undefined') return;
    removeModal();
    var panel = document.querySelector('[' + PANEL_ATTR + '="1"]');
    if (panel && panel.parentNode) panel.parentNode.removeChild(panel); // dbsext:own-ui
  }

  var escapeHandler = null;
  function removeModal() {
    if (typeof document === 'undefined') return;
    var modal = document.querySelector('[' + MODAL_ATTR + '="1"]');
    if (modal && modal.parentNode) modal.parentNode.removeChild(modal); // dbsext:own-ui
    if (escapeHandler && typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', escapeHandler);
    }
    escapeHandler = null;
  }

  function hasPanel() {
    return typeof document !== 'undefined' &&
      Boolean(document.querySelector('[' + PANEL_ATTR + '="1"]'));
  }

  function findInsertionPoint() {
    if (typeof document === 'undefined') return null;
    var forms = document.querySelectorAll('form');
    for (var i = 0; i < forms.length; i++) {
      var content = String(forms[i].textContent || '').replace(/\s+/g, ' ');
      if (content.indexOf('更新日時') !== -1 && content.indexOf('運用状態') !== -1 &&
          (content.indexOf('予約登録') !== -1 || content.indexOf('削除') !== -1)) {
        return { container: forms[i].parentNode, sibling: forms[i] };
      }
    }
    return null;
  }

  function ensureStyle() {
    if (typeof document === 'undefined' || document.querySelector('[' + STYLE_ATTR + ']')) return;
    var style = document.createElement('style');
    style.setAttribute(STYLE_ATTR, '1');
    style.textContent =
      '[' + PANEL_ATTR + ']{display:flex;justify-content:flex-end;margin:12px 0}' +
      '[' + PANEL_ATTR + '] .dbsext-pb-trigger{border:1px solid #0b5cab;border-radius:6px;padding:8px 14px;background:#fff;color:#0b5cab;font-weight:700;cursor:pointer}' +
      '[' + PANEL_ATTR + '] .dbsext-pb-trigger:hover{background:#eef6fc}' +
      '[' + MODAL_ATTR + ']{position:fixed;inset:0;z-index:2147482500;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(24,38,52,.48)}' +
      '[' + MODAL_ATTR + '] .dbsext-pb-dialog{width:min(920px,100%);max-height:min(76vh,720px);overflow:hidden;border-radius:8px;background:#fff;box-shadow:0 18px 50px rgba(0,0,0,.28);color:#263442}' +
      '[' + MODAL_ATTR + '] .dbsext-pb-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #d9e5ef}' +
      '[' + MODAL_ATTR + '] .dbsext-pb-title-row{display:flex;align-items:baseline;min-width:0;overflow-x:auto}' +
      '[' + MODAL_ATTR + '] h3{margin:0;font-size:18px}' +
      '[' + MODAL_ATTR + '] .dbsext-pb-note{margin-left:14px;color:#6b7785;font-size:11px;font-weight:400;white-space:nowrap}' +
      '[' + MODAL_ATTR + '] .dbsext-pb-close{border:0;background:transparent;color:#0b5cab;font-size:14px;font-weight:700;cursor:pointer}' +
      '[' + MODAL_ATTR + '] .dbsext-pb-table-wrap{max-height:calc(min(76vh,720px) - 58px);overflow:auto;padding:0 18px 18px}' +
      '[' + MODAL_ATTR + '] table{width:100%;min-width:820px;border-collapse:collapse;font-size:13px}' +
      '[' + MODAL_ATTR + '] th,[' + MODAL_ATTR + '] td{padding:9px 10px;border-bottom:1px solid #d9e5ef;text-align:left;white-space:nowrap}' +
      '[' + MODAL_ATTR + '] th{position:sticky;top:0;background:#f2f6f9;color:#42566a;font-weight:700}' +
      '[' + MODAL_ATTR + '] tbody tr:hover{background:#f7fbff}' +
      '@media(max-width:700px){[' + MODAL_ATTR + ']{padding:10px}[' + MODAL_ATTR + '] .dbsext-pb-table-wrap{padding:0 10px 12px}}';
    (document.head || document.documentElement).appendChild(style);
  }

  function formatDate(value) {
    var date = new Date(value);
    if (isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
      weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false
    }).format(date);
  }

  function appendCell(row, tagName, value) {
    var cell = document.createElement(tagName);
    cell.textContent = value;
    row.appendChild(cell);
  }

  function openModal(portId, rows) {
    if (portId !== getPortIdFromUrl() || !rows.length || typeof document === 'undefined' || !document.body) return;
    removeModal();
    var overlay = document.createElement('div');
    overlay.setAttribute(MODAL_ATTR, '1');
    var dialog = document.createElement('div');
    dialog.className = 'dbsext-pb-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'dbsext-pb-title');
    var head = document.createElement('div'); head.className = 'dbsext-pb-head';
    var titleRow = document.createElement('div'); titleRow.className = 'dbsext-pb-title-row';
    var title = document.createElement('h3'); title.id = 'dbsext-pb-title'; title.textContent = '更新予約 ' + rows.length + '件';
    var note = document.createElement('span'); note.className = 'dbsext-pb-note'; note.textContent = '注：拡張予約の変更は当面不可。なにかあれば山村まで';
    var close = document.createElement('button'); close.type = 'button'; close.className = 'dbsext-pb-close'; close.textContent = '閉じる';
    close.addEventListener('click', removeModal);
    titleRow.appendChild(title); titleRow.appendChild(note); head.appendChild(titleRow); head.appendChild(close); dialog.appendChild(head);
    var wrap = document.createElement('div'); wrap.className = 'dbsext-pb-table-wrap';
    var table = document.createElement('table');
    var thead = document.createElement('thead'); var header = document.createElement('tr');
    ['更新日時', '運用状態', '公開', '駐輪台数制限', '反映状況'].forEach(function (label) { appendCell(header, 'th', label); });
    thead.appendChild(header); table.appendChild(thead);
    var tbody = document.createElement('tbody');
    rows.forEach(function (item) {
      var row = document.createElement('tr');
      appendCell(row, 'td', formatDate(item.updateReflectionDateTime));
      appendCell(row, 'td', item.serviceState);
      appendCell(row, 'td', item.publishFlag ? '公開' : '非公開');
      appendCell(row, 'td', item.parkingQuantityLimitationFlag ? '有効（上限' + item.parkingQuantityLimit + '台）' : '無効');
      appendCell(row, 'td', statusLabel(item.reflectionStatus));
      tbody.appendChild(row);
    });
    table.appendChild(tbody); wrap.appendChild(table); dialog.appendChild(wrap); overlay.appendChild(dialog);
    overlay.addEventListener('click', function (event) { if (event.target === overlay) removeModal(); });
    escapeHandler = function (event) { if (event.key === 'Escape') removeModal(); };
    if (typeof document.addEventListener === 'function') document.addEventListener('keydown', escapeHandler);
    document.body.appendChild(overlay); // dbsext:own-ui
  }

  function render(portId, rows) {
    removePanel();
    if (!rows.length || portId !== getPortIdFromUrl()) return;
    var insertion = findInsertionPoint();
    if (!insertion || !insertion.container) return;
    ensureStyle();
    var panel = document.createElement('div'); panel.setAttribute(PANEL_ATTR, '1'); panel.setAttribute(PANEL_ATTR + '-port', portId);
    var button = document.createElement('button'); button.type = 'button'; button.className = 'dbsext-pb-trigger';
    button.textContent = '拡張予約状況を確認（' + rows.length + '件）';
    button.addEventListener('click', function () { openModal(portId, rows); });
    panel.appendChild(button);
    insertion.container.insertBefore(panel, insertion.sibling);
  }

  function fetchAndRender(portId, force) {
    if (fetching && !force) return;
    fetching = true; var ownGeneration = ++generation;
    var actualRequest = fetch('/api/ports/' + portId + '/bookings', { credentials: 'include' })
      .then(function (response) { if (!response.ok) throw new Error('HTTP ' + response.status); return response.json(); })
      .then(function (body) { var rows = normalizeBookings(body); if (rows === null) throw new Error('予約応答の形式が不正です'); return rows; });
    var planRequest = publicPortKey(portId).then(function (key) {
      if (!key) return [];
      return fetch(STATUS_URL + '?t=' + Date.now(), { cache: 'no-store' })
        .then(function (response) { if (!response.ok) throw new Error('HTTP ' + response.status); return response.json(); })
        .then(function (body) { return normalizeSchedule(body, key); })
        .catch(function () { return []; });
    });
    Promise.all([actualRequest, planRequest])
      .then(function (values) {
        var rows = mergeSchedule(values[1], values[0]);
        if (ownGeneration === generation) {
          cachedPortId = portId;
          cachedRows = rows;
          render(portId, rows);
        }
      })
      .catch(function (error) {
        if (D.core && typeof D.core.log === 'function') D.core.log('更新予約の取得に失敗: ' + error.message, true);
      })
      .finally(function () { if (ownGeneration === generation) fetching = false; });
  }

  D.portBookings = {
    refresh: function () {
      var portId = getPortIdFromUrl();
      if (!portId) {
        activePortId = null; cachedPortId = null; cachedRows = null;
        generation++; fetching = false; removePanel(); return;
      }
      if (activePortId === portId) {
        // document_start では予約APIがフォーム描画より先に完了し得る。
        // 取得済みデータを保持し、後続のDOM変更時にGETを増やさず再描画する。
        if (!hasPanel() && cachedPortId === portId && cachedRows !== null) {
          render(portId, cachedRows);
        }
        return;
      }
      activePortId = portId; removePanel(); fetchAndRender(portId, false);
    },
    _getPortIdFromUrl: getPortIdFromUrl,
    _normalizeBookings: normalizeBookings,
    _publicPortKey: publicPortKey,
    _mergeSchedule: mergeSchedule,
    _resetForTest: function () {
      activePortId = null; cachedPortId = null; cachedRows = null;
      generation = 0; fetching = false;
    }
  };
  if (D.core && typeof D.core.onContentChange === 'function') {
    D.core.onContentChange(function () { D.portBookings.refresh(); });
  }
  if (typeof document !== 'undefined' && document.body) D.portBookings.refresh();
}(typeof globalThis !== 'undefined' ? globalThis : window));


/**
 * DBSEXT ポート情報 一括操作モジュール
 *
 * `/ports` 限定。選択した複数ポートに対し、運用状態の変更をまとめて実行する。
 *
 * ---------------------------------------------------------------------------
 * これは契約§6の原則に対する明示的な例外である
 * ---------------------------------------------------------------------------
 * 他の全モジュールは読み取り専用（GET）に徹しているが、このモジュールだけは
 * `PUT /api/ports/{portId}` を発行する。2026-08-12 人間決裁により、実機での
 * 検証（`docs/02-portal-facts.md` §5「フェーズ0.5 実施結果」）を踏まえた
 * 限定的な例外として認められている。詳細は `AGENTS.md` 禁止事項1の例外条項、
 * `docs/06-module-contract.md` §6の例外条項を参照。
 *
 * **この例外は本ファイルの書き込み先（`/api/ports/{portId}` へのPUT）に限定される。**
 * 他のいかなるエンドポイントへの更新系リクエストも許可されない。
 *
 * ---------------------------------------------------------------------------
 * 最重要の安全ルール: レコード全体を送り返す方式である
 * ---------------------------------------------------------------------------
 * 実機確認の結果、`PUT /api/ports/{portId}` は**レコード全体**を要求する
 * （部分更新ではない）。ポート名・住所・緯度経度・シェアリング設定・
 * ビーコン紐付け配列まで、画面に出ている・出ていないに関わらず全項目を
 * 含めて送り返す必要がある。
 *
 * そのため、**対象ポートごとに実行の直前で必ず`GET /api/ports/{portId}`から
 * 最新のレコードを取得し直し、変更したい項目以外は一切書き換えずに
 * そのまま`PUT`で送り返す。** 選択時に読み込んだ一覧のキャッシュや、
 * 他のポートを処理している間に古くなったデータを使い回してはいけない。
 * さもないと、意図しない項目（シェアリング設定・予約数・ビーコン紐付け等）
 * を静かに壊す恐れがある。取得した応答が本当に完全なレコードかも検証する
 * （`isValidPortDetailRecord()`。2026-08-12 独立監査で「形を検証していない」と
 * 指摘され対応した）。
 *
 * ---------------------------------------------------------------------------
 * 変更対象フィールドの確度について
 * ---------------------------------------------------------------------------
 * - `serviceState`（運用状態）: `investigation/probe_service_state_options.py`
 *   （2026-08-12・非破壊。ドロップダウンを開いて選択肢を読むだけで何も選ばず閉じた）で
 *   全選択肢を確認済み: 「運用中」「運用中（貸出制限中）」「一時駐輪用」「一時休止中」「停止中」。
 *   「停止中」「一時休止中」は2026-08-12にPUTでの往復を実測済み（`docs/02-portal-facts.md`§5）。
 *   残り3値（「運用中」「運用中（貸出制限中）」「一時駐輪用」）も2026-08-13、依頼者立ち会いの
 *   もと本機能自体で実際に変更し、ポータル画面上で正しく反映されることを実機確認済み
 * - `publishFlag`（公開・非公開）: `investigation/probe_port_field_mapping.py`
 *   （2026-08-12・非破壊。敦賀エリア8ポートで詳細画面のラジオボタン選択状態と
 *   `GET /api/ports/{id}`の`publishFlag`を突き合わせ）で、**8件すべて`公開`⇔`true`が一致**
 *   することを確認済み。`false`⇔`非公開`の対応は当時サンプルが無く推論（消去法）だったが、
 *   2026-08-13、依頼者立ち会いのもと本機能自体で実際に`非公開`へ変更し、ポータル画面上で
 *   正しく反映されることを実機確認済み（推論どおりの対応で確定）
 *
 * ---------------------------------------------------------------------------
 * 実行中の画面・エリア変更に対する安全装置（2026-08-12 独立監査で指摘・対応）
 * ---------------------------------------------------------------------------
 * 逐次実行は複数秒〜数十秒かかりうる。その間に利用者が `/ports` から離れたり
 * 別エリアを選び直したりした場合、**古い対象への書き込みを続けてはいけない。**
 * `activeRunToken` で「今有効な実行」を1つに絞り、各行の処理直前・直後に
 * 画面パス・選択中エリア・トークンの一致を再確認する（`isRunStillValid()`）。
 * 不一致になった時点で、実行中の1件だけ完了させ、以降は「中断」と同じ扱いで
 * スキップする。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var PANEL_ATTR = 'data-dbsext-port-bulk-panel';
  var PACE_MS = 700; // 行間の意図的な待機。タイトループにしない
  var CACHE_TTL_MS = 60 * 1000; // 1分。一覧の再取得負荷を抑えるだけの短いキャッシュ

  // 運用状態の選択肢。実機のドロップダウンを非破壊で読んで確認済み（上記コメント参照）
  var SERVICE_STATE_OPTIONS = ['運用中', '運用中（貸出制限中）', '一時駐輪用', '一時休止中', '停止中'];
  // 公開設定の選択肢。true=公開 / false=非公開（上記コメント参照。非公開側は推論）
  var PUBLISH_FLAG_OPTIONS = [
    { label: '公開', value: true },
    { label: '非公開', value: false }
  ];
  // 2026-08-12: 実機の非破壊調査（上記コメント参照）で公開⇔trueの対応を確認できたため有効化
  var PUBLISH_FLAG_VERIFIED = true;
  var NO_CHANGE = '__no_change__';

  var cacheByArea = Object.create(null); // areaId -> { rows, timestamp }
  // portId -> { value: boolean|null, timestamp }。表示専用（書き込み判定には使わない。
  // 書き込み直前は必ず startExecution() が別途 fetchPortDetail() で取り直す）
  var publishFlagCache = Object.create(null);
  // ensurePublishFlags()の同時GET数を絞るスロット状態（`platform-page.js`の
  // runWithBeaconPortSlot()と同じ考え方。2026-08-12独立監査「一覧の行数ぶん
  // 無制限に同時発行している」への対応）
  var publishFlagSlotsActive = 0;
  var publishFlagSlotQueue = [];
  var PUBLISH_FLAG_CONCURRENCY = 3;
  var selectedIds = Object.create(null); // portId -> true
  var currentGeneration = 0; // 画面/エリアの世代（エリア切替・離脱のたびに進める。早期無効化用）
  var listFetchSeq = 0; // 一覧取得の通し番号（フェッチ開始のたびに進める。追い越し検知用）
  var activeRunToken = 0; // 逐次実行の世代（実行開始のたびに進める）
  var runState = null; // { aborted, results, total, token }

  // ---------------------------------------------------------------------------
  // ヘルパ
  // ---------------------------------------------------------------------------

  function isValidPortalId(value) {
    return typeof value === 'string' && value.length >= 1 && value.length <= 256 && /^[A-Za-z0-9:_-]+$/.test(value);
  }

  /** `beacons.js` と同じ手法。URLの `selected-area-id` を読む */
  function getSelectedAreaId() {
    if (typeof location === 'undefined' || !location.search) return null;
    var match = location.search.match(/[?&]selected-area-id=([^&]+)/);
    if (!match) return null;
    try {
      var decoded = decodeURIComponent(match[1]);
      if (isValidPortalId(decoded)) return decoded;
    } catch (e) {
      // 不正な percent encoding
    }
    return null;
  }

  function isPortsListPath() {
    return typeof location !== 'undefined' && location.pathname === '/ports';
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild); // dbsext:own-ui
  }

  // 実機確認済みのレコード全項目（敦賀「19.ニューサンピア敦賀」でのPUTボディ実測。
  // `docs/02-portal-facts.md` §5参照）。**この一覧が唯一の宣言場所。**
  // 2026-08-12 3回目独立監査「3項目しか見ておらず不完全な応答でもPUTしてしまう」
  // への対応。欠けていれば「不完全」として弾き、その行は失敗扱いにする（PUTしない）。
  // 実機の別ポートで未知のフィールドが増減する可能性はあるが、
  // **未知の欠落を検出できない方が実害（他項目の消失）が大きいため、判定は厳しめに倒す。**
  //
  // 2026-08-12 本番配信後の実機テストで「ポート詳細の応答形式が不正です」により
  // 全件失敗（`investigation/probe_port_detail_shape.py`で `GET /api/ports/{id}` を
  // 2ポート実測して確認）。**`beaconIds` は `GET` 応答に一度も含まれないキーだった。**
  // 手動PUT実測（§5）で観測した「PUTボディにbeaconIdsが含まれる」事実は、ポータル
  // 純正のVueアプリが別経路（このGETとは別のAPI）から補って送信しているためと見られ、
  // `GET`をそのまま返す本機能では最初から取得できない値だった。よって必須項目から外す。
  // `buildUpdatedRecord()` は `record` に存在するキーだけをコピーするため、
  // `beaconIds` を必須から外しても「無いものを勝手に空配列として送る」動作にはならず、
  // 実際のGET応答をそのまま返す（＝このキー自体を含まないPUTボディになる）。
  //
  // 2026-08-13 上記の503対策として一時的に入れていた「欠落時は空配列[]を補う」実装
  // （後述buildUpdatedRecord参照）が、**ビーコンが紐づくポートで紐付けを消す実害が
  // あることを敦賀エリアで確定した**（`investigation/probe_beacon_linked_port_shape.py`。
  // `GET /api/ports/{id}/beacons`でビーコン紐付き済みと確認できた敦賀5ポートすべてで、
  // `GET /api/ports/{id}`の応答に`beaconIds`キーが無かった。つまりこのキーの有無は
  // 「ビーコンの有無」を一切表さず常に省略される。結果採取:
  // `investigation/out/beacon-linked-port-detail-shape.json`）。ビーコンが紐づく
  // ポート（今回確認した敦賀20ポート全数）へ一括操作を行うたび紐付けが消えていた。
  //
  // 2026-08-13 続き: 依頼者提供の実機PUTログ（フェーズ0.5、DevTools記録）と
  // `GET /api/ports/{id}/beacons`応答を突き合わせたところ、実際に送信された
  // `beaconIds`配列の値が、この`/beacons`応答の`portBeaconId`フィールドと
  // **完全一致**することが確認できた（`investigation/probe_beacon_id_field_match.py`）。
  // これにより`fetchPortBeaconIds()`（読み取り専用）で正しい`beaconIds`値そのものを
  // 復元してPUTできるようになった。復元に失敗した場合（応答形式が不正・
  // `portBeaconId`が欠けている等）だけ**推測でPUTせず、その行を失敗扱いにする**
  // （安全側優先。`buildUpdatedRecord()`が例外を投げ、既存の1件失敗時の継続処理に乗る）。
  var REQUIRED_RECORD_KEYS = [
    'portUniqueCode', 'portNameJa', 'portNameEn', 'portBusinessType',
    'affiliationAreaId', 'affiliationBlockId', 'serviceState', 'publishFlag',
    'location', 'globalLocationLatitude', 'globalLocationLongitude',
    'portAddressPostCode', 'portAddressPrefecture', 'portAddressMunicipalities',
    'portAddressBuilding', 'businessHoursStartTime', 'businessHoursEndTime',
    'businessHoursNote', 'portImageId', 'directionsComment', 'note',
    'sharingSetting', 'portRange', 'rackCount', 'parkingQuantityLimitationFlag',
    'portAppropriateVehicleQuantity', 'parkingQuantity', 'returnReservationQuantity',
    'lastReceivedTs', 'returnableVehicleQuantity',
    'portSharedBys', 'portSharingTos', 'landownerSettlements'
  ];
  var REQUIRED_ARRAY_KEYS = ['portSharedBys', 'portSharingTos', 'landownerSettlements'];

  /**
   * `GET /api/ports/{id}` の応答が本当に完全なレコードかを確認する。
   * 2026-08-12 独立監査（1回目・3回目）「形を検証せずPUTしている」「3項目しか
   * 見ておらず不完全な応答でも通る」への対応。ポートIDそのものはレコード本文に
   * 含まれない仕様（実機確認済み）のため、一致確認はできないが、既知の
   * 必須フィールド**全項目**の存在・型を確かめる。
   */
  function isValidPortDetailRecord(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    for (var i = 0; i < REQUIRED_RECORD_KEYS.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(record, REQUIRED_RECORD_KEYS[i])) return false;
    }
    if (typeof record.serviceState !== 'string') return false;
    if (typeof record.publishFlag !== 'boolean') return false;
    for (var j = 0; j < REQUIRED_ARRAY_KEYS.length; j++) {
      if (!Array.isArray(record[REQUIRED_ARRAY_KEYS[j]])) return false;
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // API呼び出し
  // ---------------------------------------------------------------------------

  /** 一覧取得（読み取り専用）。areaId/portIdはポータル自身が発行するID形式（コロン込み）で、
   * 実機確認済みのURLはコロンをエンコードしない形だったため、ここでも合わせる */
  function fetchPortsList(areaId) {
    var url = '/api/ports/bulk?areaIds=' + areaId;
    return fetch(url, { credentials: 'include' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (items) {
      return Array.isArray(items) ? items : [];
    });
  }

  /**
   * 対象ポートの最新レコードを取得（読み取り専用）。実行の直前に毎回呼ぶこと。
   * 応答の形も検証する（不正なら例外を投げ、呼び出し側で「失敗」として扱う）。
   */
  function fetchPortDetail(portId) {
    var url = '/api/ports/' + portId;
    return fetch(url, { credentials: 'include' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (record) {
      if (!isValidPortDetailRecord(record)) {
        throw new Error('ポート詳細の応答形式が不正です');
      }
      return record;
    });
  }

  /**
   * 対象ポートに紐づくビーコンIDの配列を、実際の紐付けから正しく復元する（読み取り専用）。
   * `beacons.js`/`platform-page.js`のfetchBeaconsByAreaと同じ、ビーコン一覧機能が
   * 既に使っているAPI（`GET /api/ports/{id}/beacons`）。
   *
   * `GET /api/ports/{id}`（`fetchPortDetail`）の応答は`beaconIds`キーを常に省略し、
   * それはビーコンの有無を表さない（2026-08-13 敦賀20ポート全数調査で確認。
   * 上記`REQUIRED_RECORD_KEYS`のコメント参照）。
   *
   * 2026-08-13 依頼者提供の実機PUTログ（フェーズ0.5・敦賀「19.ニューサンピア敦賀」
   * `PORT:01KY4PF9WD29EZHYZPCBFC7ZRW-t`、DevTools記録）で、実際に送信された
   * `beaconIds: ["BECN:01KYWEZ37GJT9ZGK9B8XZQYY8F-t"]` が、この`/beacons`APIの
   * 応答項目の`portBeaconId`フィールドと**完全一致**することを実機で確認した
   * （`investigation/probe_beacon_id_field_match.py`。同じポート・同じ値で照合）。
   * よってこの関数は「紐づきの有無」だけでなく**正しい値そのもの**を復元して返す。
   *
   * 応答が期待した形でない場合（配列でない、`portBeaconId`が空文字/非文字列等）は
   * 例外を投げる。復元できない値を推測で埋めるより、その行を失敗させるほうが安全なため
   * （安全側優先。呼び出し側`processIndex`はこの例外をそのまま伝播させ「失敗」として扱う）。
   */
  function fetchPortBeaconIds(portId) {
    var url = '/api/ports/' + portId + '/beacons';
    return fetch(url, { credentials: 'include' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (body) {
      var items = Array.isArray(body) ? body
        : (body && Array.isArray(body.dataList)) ? body.dataList
        : (body && Array.isArray(body.items)) ? body.items
        : (body && Array.isArray(body.data)) ? body.data
        : null;
      if (!Array.isArray(items)) {
        throw new Error('ビーコン一覧の応答形式が不正です');
      }
      var ids = [];
      for (var i = 0; i < items.length; i++) {
        var id = items[i] && items[i].portBeaconId;
        if (typeof id !== 'string' || !id) {
          throw new Error('ビーコン識別番号の形式が不正です');
        }
        ids.push(id);
      }
      return ids;
    });
  }

  /**
   * レコード全体を送り返す。**唯一の書き込みエンドポイント。**
   * `record` は直前の `fetchPortDetail` の結果をそのまま使い、
   * 変更したいフィールドだけを書き換えたものであること。
   */
  function putPortDetail(portId, record) {
    var url = '/api/ports/' + portId;
    return fetch(url, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(record)
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res;
    });
  }

  // ---------------------------------------------------------------------------
  // パネル構築
  // ---------------------------------------------------------------------------

  function ensurePanel() {
    var existing = document.querySelector('[' + PANEL_ATTR + ']');
    if (existing) return existing;

    var insertion = findInsertionPoint();
    if (!insertion) return null;

    var panel = document.createElement('div');
    panel.setAttribute(PANEL_ATTR, '1');
    panel.className = 'dbsext-port-bulk-panel';

    var heading = document.createElement('h2');
    heading.textContent = 'ポート一括操作（拡張）';
    panel.appendChild(heading);

    var status = document.createElement('div');
    status.className = 'dbsext-port-bulk-status';
    panel.appendChild(status);

    var toolbar = document.createElement('div');
    toolbar.className = 'dbsext-port-bulk-toolbar';
    panel.appendChild(toolbar);

    var tableWrap = document.createElement('div');
    tableWrap.className = 'dbsext-port-bulk-table-wrap';
    tableWrap.setAttribute('data-dbsext-table-scroll', '1');
    panel.appendChild(tableWrap);

    var confirmBox = document.createElement('div');
    confirmBox.className = 'dbsext-port-bulk-confirm';
    confirmBox.style.display = 'none';
    panel.appendChild(confirmBox);

    var resultsBox = document.createElement('div');
    resultsBox.className = 'dbsext-port-bulk-results';
    resultsBox.style.display = 'none';
    panel.appendChild(resultsBox);

    if (insertion.targetSibling) {
      insertion.container.insertBefore(panel, insertion.targetSibling);
    } else {
      insertion.container.appendChild(panel);
    }

    return panel;
  }

  /** ポータル標準の表の直前に置く（`beacons.js` の `findInsertionPoint` と同じ考え方） */
  function findInsertionPoint() {
    var portalTable = document.querySelector('.el-table:not([data-dbsext-port-bulk-table])');
    if (!portalTable) {
      // 表がまだ描画されていない場合は本文の適当な位置に足す
      var main = document.querySelector('main') || document.body;
      return main ? { container: main, targetSibling: main.firstChild } : null;
    }
    var section = portalTable;
    while (section && section !== document.body && section !== document.documentElement) {
      if (section.classList && section.classList.contains('mb-4') && section.parentNode) {
        return { container: section.parentNode, targetSibling: section };
      }
      section = section.parentNode;
    }
    return portalTable.parentNode ? { container: portalTable.parentNode, targetSibling: portalTable } : null;
  }

  /**
   * ポータル純正の`.el-table`を表示/非表示にする（依頼1対応）。
   * 削除・移動はしない（契約§6）。`display`を切り替えるだけ。
   * SPA再描画で純正表のDOMノードが作り直される場合に備え、毎回その場で探し直す。
   */
  function setNativeTableHidden(hidden) {
    var t = document.querySelector('.el-table:not([data-dbsext-port-bulk-table])');
    if (t) t.style.display = hidden ? 'none' : '';
    return t;
  }

  function setStatus(panel, text, kind) {
    var status = panel.querySelector('.dbsext-port-bulk-status');
    if (!status) return;
    status.textContent = text || '';
    status.className = 'dbsext-port-bulk-status' + (kind ? ' dbsext-port-bulk-status--' + kind : '');
  }

  // ---------------------------------------------------------------------------
  // 表の描画（自前表。custom-table アダプタを使う）
  // ---------------------------------------------------------------------------

  /**
   * 表をデータ更新で描き直す場合に、利用者が操作中の状態を引き継ぐ。
   * custom-table は再描画時に state を作り直すため、条件オブジェクトを複製して
   * 次の表へ渡す（元の state を共有すると新旧表のイベントが混線する）。
   */
  function snapshotTableState(result) {
    var state = result && result.state;
    if (!state) return null;
    var snapshot = {
      sortColIndex: state.sortColIndex,
      sortOrder: state.sortOrder,
      conditions: {},
      focus: null
    };
    var conditions = state.conditions || {};
    for (var key in conditions) {
      if (!Object.prototype.hasOwnProperty.call(conditions, key) || !conditions[key]) continue;
      var condition = conditions[key];
      snapshot.conditions[key] = {
        kind: condition.kind,
        text: condition.text,
        min: condition.min,
        max: condition.max
      };
    }
    // 表の再構築でフォーカスが古い入力欄と一緒に失われないよう、
    // 現在操作中の絞り込み欄を列番号・種別・選択範囲で記録する。
    if (typeof document !== 'undefined' && result.table && document.activeElement) {
      var active = document.activeElement;
      var headerRows = result.table.querySelectorAll ? result.table.querySelectorAll('thead tr') : [];
      var headerRow = headerRows && headerRows[0];
      var controls = [
        { selector: '[data-dbsext-filter]', key: 'text' },
        { selector: '[data-dbsext-filter-min]', key: 'min' },
        { selector: '[data-dbsext-filter-max]', key: 'max' },
        { selector: '[data-dbsext-filter-select]', key: 'text' }
      ];
      if (headerRow && headerRow.children) {
        for (var columnIndex = 0; columnIndex < headerRow.children.length; columnIndex++) {
          var th = headerRow.children[columnIndex];
          var node = active;
          var inside = false;
          while (node) {
            if (node === th) { inside = true; break; }
            node = node.parentNode;
          }
          if (!inside) continue;
          for (var ci = 0; ci < controls.length; ci++) {
            var control = th.querySelector ? th.querySelector(controls[ci].selector) : null;
            if (control !== active) continue;
            snapshot.focus = {
              columnIndex: columnIndex,
              key: controls[ci].key,
              selectionStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
              selectionEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null
            };
            break;
          }
          if (snapshot.focus) break;
        }
      }
    }
    return snapshot;
  }

  /** データ更新で表を作り直した後、直前に操作していた絞り込み欄へフォーカスを戻す。 */
  function restoreTableFocus(table, focus) {
    if (!table || !focus || typeof focus.columnIndex !== 'number') return;
    var headerRows = table.querySelectorAll ? table.querySelectorAll('thead tr') : [];
    var headerRow = headerRows && headerRows[0];
    if (!headerRow || !headerRow.children || !headerRow.children[focus.columnIndex]) return;
    var th = headerRow.children[focus.columnIndex];
    var selectorByKey = {
      text: '[data-dbsext-filter]',
      min: '[data-dbsext-filter-min]',
      max: '[data-dbsext-filter-max]'
    };
    // select式はtextキーでも入力欄と衝突しない列定義なので、まずselectを探す。
    var control = th.querySelector ? th.querySelector('[data-dbsext-filter-select]') : null;
    var selector = selectorByKey[focus.key];
    if (!control && selector && th.querySelector) control = th.querySelector(selector);
    if (!control || typeof control.focus !== 'function') return;
    control.focus();
    if (typeof focus.selectionStart === 'number' && typeof focus.selectionEnd === 'number' &&
        typeof control.setSelectionRange === 'function') {
      try { control.setSelectionRange(focus.selectionStart, focus.selectionEnd); } catch (e) {}
    }
  }

  function isCurrentRenderedTable(panel, rows, areaId, generation) {
    return isPortsListPath() && getSelectedAreaId() === areaId &&
      currentGeneration === generation &&
      panel.__dbsextPortBulkRenderedAreaId === areaId &&
      panel.__dbsextPortBulkRenderedRows === rows &&
      panel.__dbsextPortBulkRenderGeneration === generation;
  }

  function renderTable(panel, rows, renderAreaId, renderGeneration) {
    var tableWrap = panel.querySelector('.dbsext-port-bulk-table-wrap');
    if (!tableWrap) return;

    var previousState = snapshotTableState(panel.__dbsextPortBulkTableResult);

    // **一覧が入れ替わるたびに選択状態を今の行に合わせる。**
    // 2026-08-12 独立監査「古い選択IDを実行対象にできる」への対応。
    // 一覧から消えた・識別番号が不正な行の選択は残さない
    var validIds = Object.create(null);
    for (var r = 0; r < rows.length; r++) {
      if (rows[r] && isValidPortalId(rows[r].portId)) validIds[rows[r].portId] = true;
    }
    for (var key in selectedIds) {
      if (!validIds[key]) delete selectedIds[key];
    }

    var areaId = renderAreaId || getSelectedAreaId();

    var columns = [
      {
        label: '選択',
        value: function (row) { return selectedIds[row.portId] ? '1' : '0'; },
        render: function (td, row) {
          // 識別番号が不正な行は選択させない（そのまま書き込みURLへ連結されるため）
          if (!isValidPortalId(row.portId)) {
            td.textContent = '（識別番号不正）';
            return;
          }
          var checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.className = 'dbsext-port-bulk-checkbox';
          // 見出しの「一括選択」チェックボックスが、表示中の行を辿るための目印。
          // data-dbsext-* ではない自前の属性なので ATTR_KIND への登録は不要
          checkbox.setAttribute('data-port-id', row.portId);
          checkbox.checked = !!selectedIds[row.portId];
           checkbox.addEventListener('change', function () {
            if (!isCurrentRenderedTable(panel, rows, renderAreaId, renderGeneration)) {
              checkbox.checked = false;
              return;
            }
            if (checkbox.checked) selectedIds[row.portId] = true;
            else delete selectedIds[row.portId];
            updateToolbar(panel);
            syncSelectAllHeaderCheckbox(panel);
          });
          td.appendChild(checkbox);
        }
      },
      {
        label: 'ポート識別番号',
        value: function (row) { return row.portUniqueCode != null ? String(row.portUniqueCode) : ''; },
        render: function (td, row) {
          var text = row.portUniqueCode != null ? String(row.portUniqueCode) : '';
          // オリジナルの一覧行と同様、個別編集画面をタブ開きにする（依頼2対応）。
          // 識別番号が不正な行はリンク化しない（URLへそのまま連結されるため）
          if (!isValidPortalId(row.portId)) {
            td.textContent = text;
            return;
          }
          var a = document.createElement('a');
          a.className = 'dbsext-cell-link';
          a.setAttribute('href', '/ports/' + row.portId + (areaId ? '?selected-area-id=' + areaId : ''));
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener');
          a.textContent = text;
          td.appendChild(a);
        }
      },
      { label: 'ポート名', value: function (row) { return row.portNameJa || ''; } },
      { label: '運用状態', value: function (row) { return row.serviceState || ''; } },
      {
        // 一覧API（GET /api/ports/bulk）にはpublishFlagが含まれない（実機確認済み。
        // investigation/probe_port_list_shape.py）ため、この列は行ごとに個別GETした
        // 結果（publishFlagCache）を表示する。ensurePublishFlags()が非同期で埋める
        label: '公開設定',
        // 「公開」「非公開」以外の値は無い列挙値のため、絞り込みは文字入力ではなく
        // プルダウン選択式にする（table-kit.js のFILTER_SELECT。完全一致で絞り込む）。
        // PUBLISH_FLAG_OPTIONSのlabelをそのまま使い、表記のずれを防ぐ
        filterOptions: PUBLISH_FLAG_OPTIONS.map(function (o) { return o.label; }),
        value: function (row) {
          var entry = publishFlagCache[row.portId];
          if (!entry || entry.value === null || entry.value === undefined) return '';
          return entry.value ? '公開' : '非公開';
        },
        render: function (td, row) {
          td.setAttribute('data-publish-cell-port-id', row.portId);
          var entry = publishFlagCache[row.portId];
          if (!entry) { td.textContent = '取得中…'; return; }
          if (entry.value === null || entry.value === undefined) { td.textContent = '不明'; return; }
          td.textContent = entry.value ? '公開' : '非公開';
        }
      }
    ];

    var result = D.customTable.render({
      container: tableWrap,
      rows: rows,
      columns: columns,
      tableAttrs: { 'data-dbsext-port-bulk-table': '1' },
      emptyText: '絞り込み条件に一致するポートはありません。',
      initialState: previousState,
      // 2026-08-12独立監査「絞り込み・並替のたびにtbodyが再構築されるが、見出しの
      // 一括選択チェックボックスのchecked/indeterminateが古いままになる」への対応。
      // custom-table.jsのrefresh()（絞り込み・並替時）のたびにこのコールバックが
      // 呼ばれるので、その場で見出しの見た目を今のtbodyに合わせ直す
      onRefresh: function () { syncSelectAllHeaderCheckbox(panel); }
    });

    panel.__dbsextPortBulkTableResult = result;

    addSelectAllHeaderCheckbox(panel, result && result.table, rows, renderAreaId, renderGeneration);
    restoreTableFocus(result && result.table, previousState && previousState.focus);
  }

  /** 同じデータに対する再適用では表とツールバーを作り直さない。 */
  function renderIfNeeded(panel, areaId, rows) {
    var table = panel.querySelector('[data-dbsext-port-bulk-table]');
    var toolbar = panel.querySelector('.dbsext-port-bulk-toolbar');
    var hasToolbar = toolbar && toolbar.querySelector('.dbsext-port-bulk-exec-btn');
    var sameRender = panel.__dbsextPortBulkRenderedAreaId === areaId &&
      panel.__dbsextPortBulkRenderedRows === rows &&
      panel.__dbsextPortBulkRenderGeneration === currentGeneration;
    if (sameRender && table && hasToolbar) return false;

    var renderGeneration = currentGeneration;
    renderTable(panel, rows, areaId, renderGeneration);
    renderToolbar(panel, rows, areaId, renderGeneration);
    panel.__dbsextPortBulkRenderedAreaId = areaId;
    panel.__dbsextPortBulkRenderedRows = rows;
    panel.__dbsextPortBulkRenderGeneration = renderGeneration;
    return true;
  }

  /**
   * 選択列の見出しに「表示中の行を一括選択/解除」するチェックボックスを追加する（依頼5対応）。
   * オリジナルの車両情報表（ポータル純正）の見出しチェックボックスと同じ考え方。
   *
   * 自前表(`custom-table.js`)は絞り込みで非該当行を**tbodyから完全に取り除く**方式のため、
   * 「その時点でtbodyに存在する行」＝「絞り込み後に見えている行」となる。よって
   * ハンドラは、tbody内に今ある `.dbsext-port-bulk-checkbox` の `data-port-id` を
   * 一括で選択/解除するだけでよい（`table-tools.js`の`hookVisibleSelectAll()`と
   * 同じ考え方だが、ポータル純正のVue状態を経由しない自前チェックボックスのため
   * `.checked`を直接書き換えてよい）。
   */
  function addSelectAllHeaderCheckbox(panel, table, rows, renderAreaId, renderGeneration) {
    if (!table) return;
    var headerRow = table.querySelector('thead tr');
    if (!headerRow || !headerRow.children[0]) return;
    var th = headerRow.children[0];

    var checkbox = th.querySelector('.dbsext-port-bulk-select-all');
    if (!checkbox) {
      checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'dbsext-port-bulk-select-all';
      checkbox.title = '表示中の行をすべて選択／解除';
      checkbox.addEventListener('click', function (e) { e.stopPropagation(); });
      checkbox.addEventListener('change', function () {
        if (!isCurrentRenderedTable(panel, rows, renderAreaId, renderGeneration)) {
          checkbox.checked = false;
          checkbox.indeterminate = false;
          return;
        }
        var tbody = table.querySelector('tbody');
        var rowCheckboxes = tbody ? tbody.querySelectorAll('.dbsext-port-bulk-checkbox') : [];
        var shouldSelect = checkbox.checked;
        for (var i = 0; i < rowCheckboxes.length; i++) {
          var cb = rowCheckboxes[i];
          var pid = cb.getAttribute('data-port-id');
          if (!pid) continue;
          cb.checked = shouldSelect;
          if (shouldSelect) selectedIds[pid] = true;
          else delete selectedIds[pid];
        }
        updateToolbar(panel);
      });
      th.insertBefore(checkbox, th.firstChild);
    }
    syncSelectAllHeaderCheckbox(panel);
  }

  /** 見出しチェックボックスの見た目を、今の選択状態（全選択/一部選択/未選択）に合わせる */
  function syncSelectAllHeaderCheckbox(panel) {
    var tableWrap = panel.querySelector('.dbsext-port-bulk-table-wrap');
    var headerCheckbox = tableWrap && tableWrap.querySelector('.dbsext-port-bulk-select-all');
    if (!headerCheckbox) return;
    var rowCheckboxes = tableWrap.querySelectorAll('.dbsext-port-bulk-checkbox');
    var total = rowCheckboxes.length;
    var checkedCount = 0;
    for (var i = 0; i < total; i++) {
      if (rowCheckboxes[i].checked) checkedCount++;
    }
    headerCheckbox.checked = total > 0 && checkedCount === total;
    headerCheckbox.indeterminate = checkedCount > 0 && checkedCount < total;
  }

  // ---------------------------------------------------------------------------
  // ツールバー（選択件数・操作選択・実行ボタン）
  // ---------------------------------------------------------------------------

  function buildOptionEl(value, label) {
    var opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    return opt;
  }

  function renderToolbar(panel, rows, renderAreaId, renderGeneration) {
    var toolbar = panel.querySelector('.dbsext-port-bulk-toolbar');
    if (!toolbar) return;
    clearNode(toolbar);

    var countLabel = document.createElement('span');
    countLabel.className = 'dbsext-port-bulk-count';
    toolbar.appendChild(countLabel);

    var serviceSelect = document.createElement('select');
    serviceSelect.className = 'dbsext-port-bulk-service-select';
    serviceSelect.appendChild(buildOptionEl(NO_CHANGE, '運用状態を変更しない'));
    for (var i = 0; i < SERVICE_STATE_OPTIONS.length; i++) {
      serviceSelect.appendChild(buildOptionEl(SERVICE_STATE_OPTIONS[i], '運用状態を「' + SERVICE_STATE_OPTIONS[i] + '」にする'));
    }
    toolbar.appendChild(serviceSelect);

    // 公開設定は`公開⇔true`(2026-08-12・8件実測)・`非公開⇔false`(2026-08-13・
    // 依頼者立ち会いで本機能自体を使い実測)の両方向とも確認済みのため常に有効。
    // PUBLISH_FLAG_VERIFIED を参照する箇所はここ1箇所だけ
    var publishSelect = null;
    if (PUBLISH_FLAG_VERIFIED) {
      publishSelect = document.createElement('select');
      publishSelect.className = 'dbsext-port-bulk-publish-select';
      publishSelect.appendChild(buildOptionEl(NO_CHANGE, '公開設定を変更しない'));
      for (var j = 0; j < PUBLISH_FLAG_OPTIONS.length; j++) {
        publishSelect.appendChild(buildOptionEl(String(PUBLISH_FLAG_OPTIONS[j].value), '「' + PUBLISH_FLAG_OPTIONS[j].label + '」にする'));
      }
      toolbar.appendChild(publishSelect);
      publishSelect.addEventListener('change', function () { updateToolbar(panel); });
    } else {
      var note = document.createElement('span');
      note.className = 'dbsext-port-bulk-unverified-note';
      note.textContent = '公開設定の一括変更は実機検証が済むまで提供していません';
      toolbar.appendChild(note);
    }

    var execBtn = document.createElement('button');
    execBtn.type = 'button';
    execBtn.className = 'dbsext-btn dbsext-port-bulk-exec-btn';
    execBtn.textContent = '実行';
    execBtn.addEventListener('click', function () {
      onExecuteClick(panel, rows, serviceSelect.value, publishSelect ? publishSelect.value : NO_CHANGE,
        renderAreaId, renderGeneration);
    });
    toolbar.appendChild(execBtn);

    serviceSelect.addEventListener('change', function () { updateToolbar(panel); });

    updateToolbar(panel);
  }

  function updateToolbar(panel) {
    var toolbar = panel.querySelector('.dbsext-port-bulk-toolbar');
    if (!toolbar) return;
    var countLabel = toolbar.querySelector('.dbsext-port-bulk-count');
    var execBtn = toolbar.querySelector('.dbsext-port-bulk-exec-btn');
    var serviceSelect = toolbar.querySelector('.dbsext-port-bulk-service-select');
    var publishSelect = toolbar.querySelector('.dbsext-port-bulk-publish-select');

    var count = Object.keys(selectedIds).length;
    if (countLabel) countLabel.textContent = count + '件選択中';

    if (execBtn) {
      var hasAction = !!(serviceSelect && serviceSelect.value !== NO_CHANGE) ||
        !!(publishSelect && publishSelect.value !== NO_CHANGE);
      execBtn.disabled = count === 0 || !hasAction;
    }
  }

  // ---------------------------------------------------------------------------
  // 確認画面
  // ---------------------------------------------------------------------------

  function describeChanges(serviceValue, publishValue) {
    var lines = [];
    if (serviceValue !== NO_CHANGE) lines.push('運用状態 → 「' + serviceValue + '」');
    if (publishValue !== NO_CHANGE) {
      var label = publishValue === 'true' ? '公開' : '非公開';
      lines.push('公開設定 → 「' + label + '」');
    }
    return lines;
  }

  function onExecuteClick(panel, rows, serviceValue, publishValue, renderAreaId, renderGeneration) {
    // エリア切替直後に、画面から外れた古いツールバーのイベントが遅れて届いても
    // 旧行を確認画面・PUTへ進めない。DOMを消すだけでなく、世代と描画配列も照合する。
    if (!isPortsListPath() || getSelectedAreaId() !== renderAreaId ||
        currentGeneration !== renderGeneration ||
        panel.__dbsextPortBulkRenderedAreaId !== renderAreaId ||
        panel.__dbsextPortBulkRenderedRows !== rows ||
        panel.__dbsextPortBulkRenderGeneration !== renderGeneration) {
      setStatus(panel, 'エリアまたは画面が変わったため実行を取り消しました。選び直してください。', 'error');
      return;
    }
    var targetIds = Object.keys(selectedIds);
    if (targetIds.length === 0) return;

    // **確認画面を開いた時点のエリアを固定する。**
    // 2026-08-12 3回目独立監査「URLだけエリアを変えてapply()が呼ばれる前に
    // 古い確認ボタンを押すと、新エリアのrunAreaIdの下で旧エリアのtargetIdsが
    // 実行されてしまう」への対応。確定クリック時に、ここで固定した値と
    // 現在の状態が一致するかを再確認してから実行を始める（時間差を作らない）
    var confirmAreaId = getSelectedAreaId();
    var confirmGeneration = currentGeneration;

    var byId = Object.create(null);
    for (var i = 0; i < rows.length; i++) {
      if (rows[i] && rows[i].portId) byId[rows[i].portId] = rows[i];
    }

    var toolbar = panel.querySelector('.dbsext-port-bulk-toolbar');
    var tableWrap = panel.querySelector('.dbsext-port-bulk-table-wrap');
    var confirmBox = panel.querySelector('.dbsext-port-bulk-confirm');
    if (!confirmBox) return;

    clearNode(confirmBox);

    var title = document.createElement('h3');
    title.textContent = '次の内容で実行します。よろしいですか？';
    confirmBox.appendChild(title);

    var changeList = document.createElement('ul');
    var changes = describeChanges(serviceValue, publishValue);
    for (var c = 0; c < changes.length; c++) {
      var li = document.createElement('li');
      li.textContent = changes[c];
      changeList.appendChild(li);
    }
    confirmBox.appendChild(changeList);

    var targetLabel = document.createElement('p');
    targetLabel.textContent = '対象（' + targetIds.length + '件）:';
    confirmBox.appendChild(targetLabel);

    var targetList = document.createElement('ul');
    targetList.className = 'dbsext-port-bulk-confirm-targets';
    for (var t = 0; t < targetIds.length; t++) {
      var row = byId[targetIds[t]];
      var tli = document.createElement('li');
      tli.textContent = row ? row.portNameJa || targetIds[t] : targetIds[t];
      targetList.appendChild(tli);
    }
    confirmBox.appendChild(targetList);

    var btnRow = document.createElement('div');
    btnRow.className = 'dbsext-port-bulk-confirm-buttons';

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'dbsext-btn dbsext-btn--plain';
    cancelBtn.textContent = 'キャンセル';
    cancelBtn.addEventListener('click', function () {
      confirmBox.style.display = 'none';
      if (toolbar) toolbar.style.display = '';
      if (tableWrap) tableWrap.style.display = '';
    });
    btnRow.appendChild(cancelBtn);

    var confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'dbsext-btn';
    confirmBtn.textContent = '確定して実行';
    confirmBtn.addEventListener('click', function () {
      confirmBox.style.display = 'none';
      // **確定の瞬間に、確認画面を開いたときと同じエリア・同じ画面かを再確認する。**
      // 2026-08-12 3回目独立監査への対応。apply()の定期チェックを待たず、
      // この場でその場で確認することで「apply()がまだ呼ばれていない一瞬」の
      // 隙間を無くす
      if (!isPortsListPath() || getSelectedAreaId() !== confirmAreaId ||
          currentGeneration !== confirmGeneration) {
        clearNode(confirmBox);
        if (toolbar) toolbar.style.display = '';
        if (tableWrap) tableWrap.style.display = '';
        setStatus(panel, 'エリアまたは画面が変わったため実行を取り消しました。選び直してください。', 'error');
        return;
      }
      startExecution(panel, targetIds, byId, serviceValue, publishValue,
        confirmAreaId, confirmGeneration);
    });
    btnRow.appendChild(confirmBtn);

    confirmBox.appendChild(btnRow);

    confirmBox.style.display = '';
    if (toolbar) toolbar.style.display = 'none';
    if (tableWrap) tableWrap.style.display = 'none';
  }

  // ---------------------------------------------------------------------------
  // 逐次実行エンジン
  // ---------------------------------------------------------------------------

  /**
   * `beaconIdsOverride`: `record`に`beaconIds`が無い場合に補う配列。
   * `fetchPortBeaconIds()`で復元した実際の紐付けID配列（`portBeaconId`の配列。
   * ビーコン無しなら`[]`）を渡すこと。配列でない場合（復元できなかった/未実施）は、
   * 推測で埋めず例外を投げる（安全側優先。呼び出し側`processIndex`はこれをキャッチし、
   * その行を失敗扱いにしてPUTしない）。
   * `record`に既に`beaconIds`が配列で含まれる場合はこの判定自体を通らない
   * （そのまま保持されるため呼ばなくてよい。分岐は`processIndex`側にある）。
   */
  function buildUpdatedRecord(record, serviceValue, publishValue, beaconIdsOverride) {
    // **レコード全体を保つ。** 変更したいフィールドだけを上書きし、
    // それ以外は fetchPortDetail() で取得した値をそのまま残す
    var updated = {};
    for (var key in record) {
      if (Object.prototype.hasOwnProperty.call(record, key)) updated[key] = record[key];
    }
    // 2026-08-12 実機再テストで判明: `beaconIds`キーを含まないPUTはHTTP 503になる。
    // 2026-08-13 敦賀20ポート全数の非破壊調査で確定: `GET /api/ports/{id}`は
    // ビーコンの有無に関わらず常にこのキーを省略する（ビーコン紐付き済み5ポートの
    // サンプルすべてでキーが無かった。`investigation/out/beacon-linked-port-detail-shape.json`）。
    // 依頼者提供の実機PUTログとの突き合わせ（`fetchPortBeaconIds()`のコメント参照）で、
    // `GET /api/ports/{id}/beacons`の`portBeaconId`から正しい`beaconIds`値を復元できる
    // ことが確認できたため、その復元値（`beaconIdsOverride`）を使う。復元できなかった
    // 場合（`fetchPortBeaconIds()`が例外を投げた等）は推測で書き込まず、この行自体を失敗させる。
    if (!Array.isArray(updated.beaconIds)) {
      if (Array.isArray(beaconIdsOverride)) {
        updated.beaconIds = beaconIdsOverride;
      } else {
        throw new Error('ビーコン紐付けを安全に復元できないため書き込みを見送りました');
      }
    }
    if (serviceValue !== NO_CHANGE) updated.serviceState = serviceValue;
    if (publishValue !== NO_CHANGE) updated.publishFlag = publishValue === 'true';
    return updated;
  }

  function startExecution(panel, targetIds, byId, serviceValue, publishValue,
    expectedAreaId, expectedGeneration) {
    // **実行開始時点の画面・エリアを固定する。** 以後、各行の処理直前・直後に
    // これと食い違っていないかを確認する（2026-08-12 独立監査「画面・エリア
    // 切替後も一括書き込みが継続する」への対応）
    //
    // **重要**: 有効性判定は必ず `myToken`（このクロージャ自身のトークン）を
    // `activeRunToken` と比べる。グローバルな `runState.token` を見てはいけない
    // （2026-08-12 再監査で指摘: 旧実行の非同期コールバックが、その時点の
    // グローバル`runState`がたまたま自己無矛盾に見えることをもって
    // 「自分は現役」と誤判定し、新しい実行の状態を破壊しうる欠陥があった）。
    // 同様に、グローバル`runState`を書き換えるのも「自分がまだ現役の実行」の
    // ときだけに限る（`runState === myRunState` を確認してから）。
    var runAreaId = getSelectedAreaId();
    var runGeneration = currentGeneration;
    if (runAreaId !== expectedAreaId || runGeneration !== expectedGeneration) {
      setStatus(panel, 'エリアまたは画面が変わったため実行を取り消しました。選び直してください。', 'error');
      return;
    }
    var myToken = ++activeRunToken;
    var myRunState = { aborted: false, results: [], total: targetIds.length, token: myToken };
    runState = myRunState;

    var resultsBox = panel.querySelector('.dbsext-port-bulk-results');
    if (!resultsBox) return;
    clearNode(resultsBox);
    resultsBox.style.display = '';

    var progressHeading = document.createElement('h3');
    progressHeading.className = 'dbsext-port-bulk-progress-heading';
    resultsBox.appendChild(progressHeading);

    var abortBtn = document.createElement('button');
    abortBtn.type = 'button';
    abortBtn.className = 'dbsext-btn dbsext-btn--plain dbsext-port-bulk-abort-btn';
    abortBtn.textContent = '中断';
    abortBtn.addEventListener('click', function () {
      myRunState.aborted = true;
      abortBtn.disabled = true;
      abortBtn.textContent = '中断を受け付けました（実行中の1件は完了します）';
    });
    resultsBox.appendChild(abortBtn);

    var resultList = document.createElement('ul');
    resultList.className = 'dbsext-port-bulk-result-list';
    resultsBox.appendChild(resultList);

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'dbsext-btn dbsext-port-bulk-close-btn';
    closeBtn.textContent = '閉じる';
    closeBtn.style.display = 'none';
    closeBtn.addEventListener('click', function () {
      resultsBox.style.display = 'none';
      var toolbar = panel.querySelector('.dbsext-port-bulk-toolbar');
      var tableWrap = panel.querySelector('.dbsext-port-bulk-table-wrap');
      if (toolbar) toolbar.style.display = '';
      if (tableWrap) tableWrap.style.display = '';
      // 変更を反映するため一覧を再取得する
      var areaId = getSelectedAreaId();
      if (areaId) {
        delete cacheByArea[areaId];
        loadAndRender(panel, areaId, true);
      }
    });
    resultsBox.appendChild(closeBtn);

    function addResultRow(label, kind, detail) {
      var li = document.createElement('li');
      li.className = 'dbsext-port-bulk-result-item dbsext-port-bulk-result-item--' + kind;
      li.textContent = (kind === 'success' ? '✅ ' : kind === 'failed' ? '❌ ' : '⏭ ') +
        label + (detail ? '（' + detail + '）' : '');
      resultList.appendChild(li);
    }

    function updateProgressHeading(doneCount) {
      progressHeading.textContent = '実行中… ' + doneCount + ' / ' + targetIds.length + '件';
    }

    /**
     * 今もこの実行が「現役」か。
     * **必ず`myToken`と`activeRunToken`を比べる**（グローバル`runState.token`ではない）。
     */
    function isRunStillValid() {
      return activeRunToken === myToken && currentGeneration === runGeneration &&
        isPortsListPath() && getSelectedAreaId() === runAreaId;
    }

    function skipRemaining(fromIndex, reason) {
      for (var s = fromIndex; s < targetIds.length; s++) {
        var skippedRow = byId[targetIds[s]];
        var skippedLabel = skippedRow ? (skippedRow.portNameJa || targetIds[s]) : targetIds[s];
        myRunState.results.push({ portId: targetIds[s], kind: 'skipped' });
        addResultRow(skippedLabel, 'skipped', reason);
      }
      finish();
    }

    function finish() {
      abortBtn.style.display = 'none';
      closeBtn.style.display = '';
      progressHeading.textContent = '完了しました（' + targetIds.length + '件中 ' +
        myRunState.results.filter(function (r) { return r.kind === 'success'; }).length + '件成功）';
      // **自分がまだ現役の実行のときだけ**グローバル状態を書き換える。
      // 既に新しい実行に取って代わられている場合、その状態を壊してはいけない
      if (runState === myRunState) {
        runState = null;
        selectedIds = Object.create(null);
      }
    }

    function processIndex(index) {
      if (index >= targetIds.length) {
        finish();
        return;
      }

      updateProgressHeading(index);

      if (!isRunStillValid()) {
        skipRemaining(index, '画面またはエリアが変わったため中断');
        return;
      }

      if (myRunState.aborted) {
        skipRemaining(index, '中断のためスキップ');
        return;
      }

      var portId = targetIds[index];
      var row = byId[portId];
      var label = row ? (row.portNameJa || portId) : portId;

      fetchPortDetail(portId)
        .then(function (record) {
          // 取得完了までの間に画面/エリアが変わっていたら、このポートへは書き込まない
          if (!isRunStillValid()) throw new Error('画面またはエリアが変わったため中断');
          // `record`に`beaconIds`が既に配列で含まれる場合はそのまま保持されるだけなので、
          // 追加の復元（`fetchPortBeaconIds`）は不要。無い場合だけ、ビーコン紐付けを
          // 誤って消さないよう直前に正しい値を復元する（読み取り専用の追加GETが1回増える）
          if (Array.isArray(record.beaconIds)) {
            var updatedNoFetch = buildUpdatedRecord(record, serviceValue, publishValue, null);
            return putPortDetail(portId, updatedNoFetch);
          }
          return fetchPortBeaconIds(portId).then(function (beaconIds) {
            if (!isRunStillValid()) throw new Error('画面またはエリアが変わったため中断');
            var updated = buildUpdatedRecord(record, serviceValue, publishValue, beaconIds);
            return putPortDetail(portId, updated);
          });
        })
        .then(function () {
          myRunState.results.push({ portId: portId, kind: 'success' });
          addResultRow(label, 'success', null);
        })
        .catch(function (err) {
          var msg = err && err.message ? err.message : String(err);
          myRunState.results.push({ portId: portId, kind: 'failed', detail: msg });
          addResultRow(label, 'failed', msg);
        })
        .then(function () {
          // 行間に意図的な待機を入れる（タイトループにしない。setIntervalは使わない）
          global.setTimeout(function () {
            if (!isRunStillValid()) { skipRemaining(index + 1, '画面またはエリアが変わったため中断'); return; }
            processIndex(index + 1);
          }, PACE_MS);
        });
    }

    processIndex(0);
  }

  // ---------------------------------------------------------------------------
  // 取得と描画のとりまとめ
  // ---------------------------------------------------------------------------

  /**
   * 表示専用の「公開設定」列を埋めるため、一覧に出ている行のうち未取得/古いものだけ
   * `GET /api/ports/{id}`（読み取り専用）で個別に取得する。1件ずつのGETが直前で
   * 完結しないと次の書き込みに進まない実行エンジン（processIndex）とは無関係の、
   * 表示だけの並行フェッチ。失敗しても「不明」と表示するだけで実行系には影響しない。
   */
  /** 複数の一覧描画を跨いでも、公開設定プリフェッチの同時GET数を最大3件に保つ。
   * `platform-page.js`の`runWithBeaconPortSlot()`と同じ考え方 */
  function runWithPublishFlagSlot(task) {
    return new Promise(function (resolve, reject) {
      function release() {
        publishFlagSlotsActive--;
        var next = publishFlagSlotQueue.shift();
        if (next) next();
      }
      function start() {
        publishFlagSlotsActive++;
        Promise.resolve().then(task).then(function (value) {
          release();
          resolve(value);
        }, function (error) {
          release();
          reject(error);
        });
      }
      if (publishFlagSlotsActive < PUBLISH_FLAG_CONCURRENCY) {
        start();
      } else {
        publishFlagSlotQueue.push(start);
      }
    });
  }

  function ensurePublishFlags(panel, rows, areaId) {
    var now = Date.now();
    for (var i = 0; i < rows.length; i++) {
      (function (row) {
        if (!row || !isValidPortalId(row.portId)) return;
        var entry = publishFlagCache[row.portId];
        if (entry && (now - entry.timestamp < CACHE_TTL_MS)) return; // 十分新しい
        publishFlagCache[row.portId] = { value: entry ? entry.value : null, timestamp: now };
        runWithPublishFlagSlot(function () {
          return fetchPortDetail(row.portId);
        }).then(function (record) {
          publishFlagCache[row.portId] = { value: record.publishFlag, timestamp: Date.now() };
        }).catch(function () {
          publishFlagCache[row.portId] = { value: null, timestamp: Date.now() };
        }).then(function () {
          // 画面/エリアが変わっていたら、もう存在しないDOMに触らない
          if (!isPortsListPath() || getSelectedAreaId() !== areaId) return;
          var td = panel.querySelector('td[data-publish-cell-port-id="' + row.portId + '"]');
          if (!td) return;
          var e = publishFlagCache[row.portId];
          td.textContent = (e.value === null || e.value === undefined) ? '不明' : (e.value ? '公開' : '非公開');
        });
      })(rows[i]);
    }
  }

  function loadAndRender(panel, areaId, forceRefresh) {
    var now = Date.now();
    var cached = cacheByArea[areaId];
    if (!forceRefresh && cached && (now - cached.timestamp < CACHE_TTL_MS)) {
      renderIfNeeded(panel, areaId, cached.rows);
      setStatus(panel, '', null);
      ensurePublishFlags(panel, cached.rows, areaId);
      return;
    }

    // **フェッチを開始するたびに専用の通し番号を振る。**
    // 2026-08-12 再監査「同一世代で複数フェッチが走ると古い応答が上書きしうる」への対応。
    // `apply()`側の世代（currentGeneration）による早期無効化に加え、
    // 「このフェッチより後に始まったフェッチがあるか」を直接見る
    var seq = ++listFetchSeq;
    setStatus(panel, '読み込み中…', null);

    fetchPortsList(areaId).then(function (rows) {
      // 2026-08-12 再監査「エリア変更後、apply()が世代を進める前に旧応答が返る競合」への対応。
      // 世代番号だけに頼らず、**完了した時点の実際の画面状態**を直接確認する
      if (seq !== listFetchSeq) return; // 後発のフェッチに追い越された
      if (!isPortsListPath() || getSelectedAreaId() !== areaId) return; // 画面/エリアが変わった
      cacheByArea[areaId] = { rows: rows, timestamp: Date.now() };
      renderIfNeeded(panel, areaId, rows);
      setStatus(panel, '', null);
      ensurePublishFlags(panel, rows, areaId);
    }).catch(function (err) {
      if (seq !== listFetchSeq) return;
      if (!isPortsListPath() || getSelectedAreaId() !== areaId) return;
      var msg = err && err.message ? err.message : String(err);
      setStatus(panel, 'ポート一覧の取得に失敗しました: ' + msg, 'error');
    });
  }

  /** 開いている確認画面を強制的に閉じ、選択画面（ツールバー・表）へ戻す。
   * エリア切替・エリア未選択に戻ったときに呼ぶ（2026-08-12再監査「エリア切替後も
   * 古い確認画面が実行できる」への対応。確認画面のtargetIdsは旧エリアのポートを
   * 指したままになるため、切替後は無条件に破棄する） */
  function forceCloseConfirm(panel) {
    var confirmBox = panel.querySelector('.dbsext-port-bulk-confirm');
    if (!confirmBox || confirmBox.style.display === 'none') return;
    clearNode(confirmBox);
    confirmBox.style.display = 'none';
    var toolbar = panel.querySelector('.dbsext-port-bulk-toolbar');
    var tableWrap = panel.querySelector('.dbsext-port-bulk-table-wrap');
    if (toolbar) toolbar.style.display = '';
    if (tableWrap) tableWrap.style.display = '';
  }

  /** エリア切替時に、旧エリアの実行結果画面も破棄して新エリアの操作へ戻す。 */
  function forceCloseResults(panel) {
    var resultsBox = panel.querySelector('.dbsext-port-bulk-results');
    if (!resultsBox || resultsBox.style.display === 'none') return;
    clearNode(resultsBox);
    resultsBox.style.display = 'none';
  }

  /** エリア切替時に、旧エリアの行・チェックボックス・実行ボタンを同期的に破棄する。 */
  function clearStaleAreaControls(panel) {
    var toolbar = panel.querySelector('.dbsext-port-bulk-toolbar');
    var tableWrap = panel.querySelector('.dbsext-port-bulk-table-wrap');
    if (toolbar) clearNode(toolbar);
    if (tableWrap) clearNode(tableWrap);
    panel.__dbsextPortBulkRenderedAreaId = null;
    panel.__dbsextPortBulkRenderedRows = null;
    panel.__dbsextPortBulkRenderGeneration = null;
    panel.__dbsextPortBulkTableResult = null;
  }

  // ---------------------------------------------------------------------------
  D.portBulkActions = {
    apply: function () {
      if (typeof document === 'undefined' || !document.body) return;

      if (!isPortsListPath()) {
        var stale = document.querySelector('[' + PANEL_ATTR + ']');
        if (stale && stale.parentNode) {
          currentGeneration++;
          activeRunToken++; // 進行中の実行があれば次の行から自動的に中断扱いになる
          setNativeTableHidden(false); // 隠していたポータル純正表を必ず元に戻す
          stale.parentNode.removeChild(stale); // dbsext:own-ui
        }
        return;
      }

      var panel = ensurePanel();
      if (!panel) return;

      // **一括操作表を出している間は、同じ内容のポータル純正表を隠す（依頼1対応）。**
      // 削除・移動はしない。「オリジナル表示」トグルから peekShowAll/peekRestore 経由で
      // 一時的に戻せる（下記 D.portBulkActions 参照）。
      //
      // 2026-08-12独立監査で指摘・2026-08-13対応: 「オリジナル表示」中に`apply()`が
      // 再度呼ばれる（SPA再描画・エリア再選択等）と、`peekShowAll()`で戻したはずの
      // 純正表を無条件でまた隠してしまう回帰があった。`original-view.js`の
      // `isActive()`を見て、オリジナル表示中はここでの再非表示をスキップする
      // （`peekEachModule()`がトグル時に明示的に呼ぶ分だけで表示状態を決める）
      if (!D.originalView || !D.originalView.isActive || !D.originalView.isActive()) {
        setNativeTableHidden(true);
      }

      var areaId = getSelectedAreaId();
      if (!areaId) {
        // エリア未選択に戻った場合も、古い選択・実行・確認画面を持ち越さない
        currentGeneration++;
        activeRunToken++;
        selectedIds = Object.create(null);
        // 同じエリアを再選択したときも、解除前の表・チェック状態を再利用しない。
        // 描画マーカーを無効化して、再選択時に空の選択状態で表を作り直す。
        panel.__dbsextLastAreaId = null;
        panel.__dbsextPortBulkRenderedAreaId = null;
        panel.__dbsextPortBulkRenderedRows = null;
        panel.__dbsextPortBulkRenderGeneration = null;
        panel.__dbsextPortBulkTableResult = null;
        forceCloseConfirm(panel);
        forceCloseResults(panel);
        clearStaleAreaControls(panel);
        setStatus(panel, 'エリアを選択するとポート一覧が表示されます', null);
        return;
      }

      if (panel.__dbsextLastAreaId !== areaId) {
        panel.__dbsextLastAreaId = areaId;
        selectedIds = Object.create(null);
        clearStaleAreaControls(panel);
        currentGeneration++; // 前エリア向けの進行中フェッチを無効化する（早期無効化。完了時も別途直接確認する）
        activeRunToken++; // 前エリア向けの進行中実行を無効化する
        // **旧エリアのポートIDを指したままの確認画面は無条件に破棄する**
        // （2026-08-12再監査「エリア切替後も古い確認画面が実行できる」への対応）
        forceCloseConfirm(panel);
        forceCloseResults(panel);
      }

      // 実行中・確認中は表を再取得して差し替えない
      var confirmBox = panel.querySelector('.dbsext-port-bulk-confirm');
      var resultsBox = panel.querySelector('.dbsext-port-bulk-results');
      if ((confirmBox && confirmBox.style.display !== 'none') ||
          (resultsBox && resultsBox.style.display !== 'none')) {
        return;
      }

      loadAndRender(panel, areaId, false);
    },

    /**
     * 「オリジナルに戻す」表示専用（`original-view.js`から呼ばれる）。
     * この機能が隠しているポータル純正表を一時的に見せる／戻す。
     */
    peekShowAll: function () {
      if (typeof document === 'undefined') return;
      setNativeTableHidden(false);
    },
    peekRestore: function () {
      if (typeof document === 'undefined') return;
      if (isPortsListPath() && document.querySelector('[' + PANEL_ATTR + ']')) {
        setNativeTableHidden(true);
      }
    },

    // テスト用
    _resetForTests: function () {
      cacheByArea = Object.create(null);
      selectedIds = Object.create(null);
      currentGeneration = 0;
      activeRunToken = 0;
      runState = null;
      setNativeTableHidden(false);
      var stale = (typeof document !== 'undefined') && document.querySelector('[' + PANEL_ATTR + ']');
      if (stale && stale.parentNode) stale.parentNode.removeChild(stale); // dbsext:own-ui
    },
    _getSelectedIds: function () { return selectedIds; },
    _buildUpdatedRecord: buildUpdatedRecord,
    _isValidPortalId: isValidPortalId,
    _isValidPortDetailRecord: isValidPortDetailRecord,
    NO_CHANGE: NO_CHANGE,
    SERVICE_STATE_OPTIONS: SERVICE_STATE_OPTIONS,
    PUBLISH_FLAG_OPTIONS: PUBLISH_FLAG_OPTIONS,
    PUBLISH_FLAG_VERIFIED: PUBLISH_FLAG_VERIFIED
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT テーブル列制御モジュール（静的推奨幅 + 操作列制御）
 *
 * 目的:
 * 1. 車両情報（/vehicles）の横長テーブル問題に対処するため、
 *    操作系5列（メンテナンス、AT管理、解錠、再配置、AT一体型車両操作）を
 *    トグルで隠せるようにする（既定は表示）。
 * 2. デフォルトの一律200px等の広すぎる列幅に対し、画面パスとヘッダ文言の
 *    安定入力に基づき、レイアウト自己帰還のない「静的推奨幅」を CSS !important で
 *    各列・セルへ適用する（既定はON）。
 * 3. 画面レイアウト結果（clientWidth / offsetWidth / scrollWidth / Canvas / getComputedStyle 等）
 *    は一切入力として使用しない。
 * 4. <table> や wrapper 全体の幅は設定せず、Element Plus 自身の表レイアウトに任せる。
 * 5. 多段ヘッダ、未知画面、未知表形状、行数0件では安全に fail-closed (no-op) とする。
 * 6. 操作列は危険な狭幅で上書きせず、静的推奨幅の適用対象から除外する。
 *
 * 契約 §6 の遵守:
 * - DOMノードの削除・移動は一切行わない（display: none による表示制御、および col/th/td style 設定のみ）
 * - 操作ボタン自体には一切介入しない
 * - 通信は一切行わない
 * - setInterval / eval / new Function を使わない
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var ACTION_COLUMNS = [
    'メンテナンス',
    '異常回復',
    'AT管理',
    '解錠',
    '再配置',
    'AT一体型車両操作',
    'メンテ特記'
  ];

  /**
   * 画面パスおよび列名に基づく静的推奨幅テーブル（px）
   * docs/17 実測値・docs/18 教訓および 2026-12-22 実機実測に基づく。
   * 操作列は危険な狭幅を強制せず除外。
   * レイアウト読取（clientWidth, offsetWidth, Canvas, getComputedStyle 等）は一切使わない。
   */
  var STATIC_COLUMN_RECOMMENDATIONS = {
    '/users': {
      'ユーザ識別番号': 260,
      'ユーザID': 130,
      '氏名 姓': 90,
      '氏名 名': 90,
      'ユーザ種別': 120,
      'ユーザ登録状態': 110,
      '車両利用状態': 110,
      '最新利用開始日時': 160,
      '決済状態': 90,
      '強制停止状態': 90,
      '利用明細': 90
    },
    '/vehicles': {
      '': 44, // チェックボックス
      '車両識別番号': 140,
      '車両履歴': 100,
      '車両状態': 100,
      'ポート名': 200,
      'ユーザ識別番号': 260,
      '会員区分': 140,
      'ユーザーID': 140,
      'AT種別': 90,
      'BT': 80,
      '貸出日時': 160,
      'AT通知受信日時': 160,
      'AT識別番号': 140
    }
  };

  var EXPECTED_USERS_COLUMNS = [
    'ユーザ識別番号',
    'ユーザID',
    '氏名 姓',
    '氏名 名',
    'ユーザ種別',
    'ユーザ登録状態',
    '車両利用状態',
    '最新利用開始日時',
    '決済状態',
    '強制停止状態',
    '利用明細'
  ];

  var EXPECTED_VEHICLES_COLUMNS = [
    '',
    '車両識別番号',
    '車両履歴',
    '車両状態',
    'ポート名',
    'ユーザ識別番号',
    'AT種別',
    'BT',
    '貸出日時',
    'AT通知受信日時',
    'メンテナンス',
    '異常回復',
    '再配置',
    '解錠',
    'AT一体型車両操作',
    'メンテ特記',
    'AT管理',
    'AT識別番号'
  ];

  var STORAGE_FEATURE = 'showActionCols';
  var STORAGE_FEATURE_AUTOFIT = 'autoFitCols';
  var FALLBACK_STORAGE_PREFIX = 'dbsext:fallback:table-cols:';
  var UI_CONTAINER_ATTR = 'data-dbsext-table-columns';
  var TOGGLE_INPUT_ATTR = 'data-dbsext-action-toggle';
  var AUTOFIT_TOGGLE_ATTR = 'data-dbsext-autofit-toggle';

  function getScreen() {
    if (typeof location === 'undefined' || !location.pathname) return '';
    return location.pathname;
  }

  function normalizePath(screen) {
    if (!screen || typeof screen !== 'string') {
      if (typeof location !== 'undefined' && location.pathname) {
        screen = location.pathname;
      } else {
        screen = '/';
      }
    }
    if (screen.charAt(0) !== '/') screen = '/' + screen;
    screen = screen.replace(/\/+/g, '/');
    screen = screen.split('?')[0].split('#')[0];
    if (screen.length > 1 && screen.charAt(screen.length - 1) === '/') {
      screen = screen.slice(0, -1);
    }
    return screen || '/';
  }

  function getStaticRecommendations(screen) {
    if (!screen) return null;
    var normScreen = normalizePath(screen).toLowerCase();
    // 一覧ルートのみ厳密に限定（詳細画面 /users/general/... や /vehicles/.../histories 等は null）
    if (normScreen === '/users') {
      return STATIC_COLUMN_RECOMMENDATIONS['/users'];
    }
    if (normScreen === '/vehicles') {
      return STATIC_COLUMN_RECOMMENDATIONS['/vehicles'];
    }
    return null;
  }

  function getFallbackStorageKey(screen, feature) {
    return FALLBACK_STORAGE_PREFIX + normalizePath(screen) + ':' + feature;
  }

  function loadToggleState(screen) {
    try {
      var normScreen = normalizePath(screen);
      var legacyKey = 'dbsext:v1:' + normScreen + ':' + STORAGE_FEATURE;
      var fbKey = getFallbackStorageKey(screen, STORAGE_FEATURE);

      // REMARK-M6-STATE: 1. レガシー生文字列 ('true' / 'false') の救出とマイグレーション
      // stateStore.load より先にチェックし、誤って非オブジェクトとして削除されるのを防ぐ
      if (typeof localStorage !== 'undefined') {
        var legacyRaw = localStorage.getItem(legacyKey);
        if (legacyRaw === 'true' || legacyRaw === 'false') {
          var valLegacy = legacyRaw === 'true';
          if (D.stateStore && typeof D.stateStore.save === 'function') {
            var savedLegacy = false;
            try {
              savedLegacy = D.stateStore.save(screen, STORAGE_FEATURE, valLegacy, { scope: 'local' });
            } catch (e) {
              savedLegacy = false;
            }
            if (savedLegacy === true) {
              try { localStorage.removeItem(fbKey); } catch (e) {}
            } else {
              localStorage.setItem(fbKey, valLegacy ? 'true' : 'false');
              try { localStorage.removeItem(legacyKey); } catch (e) {}
            }
          } else {
            localStorage.setItem(fbKey, valLegacy ? 'true' : 'false');
            try { localStorage.removeItem(legacyKey); } catch (e) {}
          }
          return valLegacy;
        }
      }

      // 2. stateStore の正規レコード読み込み
      if (D.stateStore && typeof D.stateStore.load === 'function') {
        var val = D.stateStore.load(screen, STORAGE_FEATURE);
        if (val !== null && typeof val !== 'undefined') {
          if (typeof localStorage !== 'undefined') {
            try { localStorage.removeItem(fbKey); } catch (e) {}
          }
          return !!val;
        }
      }

      // 3. フォールバックストレージの読み込み
      if (typeof localStorage !== 'undefined') {
        var rawFallback = localStorage.getItem(fbKey);
        if (rawFallback === 'true' || rawFallback === 'false') {
          var valFb = rawFallback === 'true';
          if (D.stateStore && typeof D.stateStore.save === 'function') {
            var savedFb = false;
            try {
              savedFb = D.stateStore.save(screen, STORAGE_FEATURE, valFb, { scope: 'local' });
            } catch (e) {
              savedFb = false;
            }
            if (savedFb === true) {
              try { localStorage.removeItem(fbKey); } catch (e) {}
            }
          }
          return valFb;
        }
      }
    } catch (e) {}
    return true; // 既定は「表示」（showActionCols = true）
  }

  function saveToggleState(screen, show) {
    try {
      var normScreen = normalizePath(screen);
      var fbKey = getFallbackStorageKey(screen, STORAGE_FEATURE);
      var legacyKey = 'dbsext:v1:' + normScreen + ':' + STORAGE_FEATURE;
      var saved = false;
      if (D.stateStore && typeof D.stateStore.save === 'function') {
        try {
          saved = D.stateStore.save(screen, STORAGE_FEATURE, !!show, { scope: 'local' });
        } catch (e) {
          saved = false;
        }
      }
      if (saved === true) {
        if (typeof localStorage !== 'undefined') {
          try { localStorage.removeItem(fbKey); } catch (e) {}
        }
      } else if (typeof localStorage !== 'undefined') {
        localStorage.setItem(fbKey, show ? 'true' : 'false');
        try { localStorage.removeItem(legacyKey); } catch (e) {}
      }
    } catch (e) {}
  }

  function loadAutoFitState(screen) {
    try {
      var normScreen = normalizePath(screen);
      var legacyKey = 'dbsext:v1:' + normScreen + ':' + STORAGE_FEATURE_AUTOFIT;
      var fbKey = getFallbackStorageKey(screen, STORAGE_FEATURE_AUTOFIT);

      // REMARK-M6-STATE: 1. レガシー生文字列 ('true' / 'false') の救出とマイグレーション
      // stateStore.load より先にチェックし、誤って非オブジェクトとして削除されるのを防ぐ
      if (typeof localStorage !== 'undefined') {
        var legacyRaw = localStorage.getItem(legacyKey);
        if (legacyRaw === 'true' || legacyRaw === 'false') {
          var valLegacy = legacyRaw === 'true';
          if (D.stateStore && typeof D.stateStore.save === 'function') {
            var savedLegacy = false;
            try {
              savedLegacy = D.stateStore.save(screen, STORAGE_FEATURE_AUTOFIT, valLegacy, { scope: 'local' });
            } catch (e) {
              savedLegacy = false;
            }
            if (savedLegacy === true) {
              try { localStorage.removeItem(fbKey); } catch (e) {}
            } else {
              localStorage.setItem(fbKey, valLegacy ? 'true' : 'false');
              try { localStorage.removeItem(legacyKey); } catch (e) {}
            }
          } else {
            localStorage.setItem(fbKey, valLegacy ? 'true' : 'false');
            try { localStorage.removeItem(legacyKey); } catch (e) {}
          }
          return valLegacy;
        }
      }

      // 2. stateStore の正規レコード読み込み
      if (D.stateStore && typeof D.stateStore.load === 'function') {
        var val = D.stateStore.load(screen, STORAGE_FEATURE_AUTOFIT);
        if (val !== null && typeof val !== 'undefined') {
          if (typeof localStorage !== 'undefined') {
            try { localStorage.removeItem(fbKey); } catch (e) {}
          }
          return !!val;
        }
      }

      // 3. フォールバックストレージの読み込み
      if (typeof localStorage !== 'undefined') {
        var rawFallback = localStorage.getItem(fbKey);
        if (rawFallback === 'true' || rawFallback === 'false') {
          var valFb = rawFallback === 'true';
          if (D.stateStore && typeof D.stateStore.save === 'function') {
            var savedFb = false;
            try {
              savedFb = D.stateStore.save(screen, STORAGE_FEATURE_AUTOFIT, valFb, { scope: 'local' });
            } catch (e) {
              savedFb = false;
            }
            if (savedFb === true) {
              try { localStorage.removeItem(fbKey); } catch (e) {}
            }
          }
          return valFb;
        }
      }
    } catch (e) {}
    return true; // 既定は有効（静的CSS方式のため安全）
  }

  function saveAutoFitState(screen, enabled) {
    try {
      var normScreen = normalizePath(screen);
      var fbKey = getFallbackStorageKey(screen, STORAGE_FEATURE_AUTOFIT);
      var legacyKey = 'dbsext:v1:' + normScreen + ':' + STORAGE_FEATURE_AUTOFIT;
      var saved = false;
      if (D.stateStore && typeof D.stateStore.save === 'function') {
        try {
          saved = D.stateStore.save(screen, STORAGE_FEATURE_AUTOFIT, !!enabled, { scope: 'local' });
        } catch (e) {
          saved = false;
        }
      }
      if (saved === true) {
        if (typeof localStorage !== 'undefined') {
          try { localStorage.removeItem(fbKey); } catch (e) {}
        }
      } else if (typeof localStorage !== 'undefined') {
        localStorage.setItem(fbKey, enabled ? 'true' : 'false');
        try { localStorage.removeItem(legacyKey); } catch (e) {}
      }
    } catch (e) {}
  }

  /**
   * 列の見出し名を取り出す。
   * table-tools の自前UIが付加されている場合でも元の見出し名を取得する。
   * SPA での DOM 再利用時に古い data-dbsext-orig-title 属性が残っていても、
   * 自前UIを除外した最新の可視テキストを優先して取得する。
   */
  function headerName(th) {
    if (!th) return '';

    if (typeof th.cloneNode === 'function') {
      var clone = th.cloneNode(true);
      var own = clone.querySelectorAll(
        '[data-dbsext-sort],[data-dbsext-filter],[data-dbsext-filter-select],[data-dbsext-filter-min],[data-dbsext-filter-max],[data-dbsext-collapse-hint],.dbsext-th-sort,.dbsext-th-filters,.dbsext-own-ui'
      );
      for (var i = 0; i < own.length; i++) {
        if (own[i].parentNode) own[i].parentNode.removeChild(own[i]); // dbsext:own-ui
      }
      return (clone.textContent || '').trim();
    }
    return (th.textContent || '').trim();
  }

  function findActionColumnIndices(headerTable) {
    if (!headerTable) return [];
    var ths = headerTable.querySelectorAll('thead th, tr th');
    var indices = [];
    for (var i = 0; i < ths.length; i++) {
      var text = headerName(ths[i]);
      for (var k = 0; k < ACTION_COLUMNS.length; k++) {
        if (text === ACTION_COLUMNS[k]) {
          indices.push(i);
          break;
        }
      }
    }
    return indices;
  }

  function isMultiRowOrSpanHeader(headerTable) {
    if (!headerTable) return false;
    var thead = headerTable.querySelector('thead');
    var rows = thead ? thead.querySelectorAll('tr') : headerTable.querySelectorAll('tr');
    if (rows.length > 1) return true;
    var ths = headerTable.querySelectorAll('th');
    for (var i = 0; i < ths.length; i++) {
      var th = ths[i];
      var cs = parseInt(th.getAttribute('colspan') || '1', 10);
      var rs = parseInt(th.getAttribute('rowspan') || '1', 10);
      if ((!isNaN(cs) && cs > 1) || (!isNaN(rs) && rs > 1)) {
        return true;
      }
    }
    return false;
  }

  /**
   * チェックボックス要素またはクラスを持つか判定 (REMARK-TABLE-02)
   */
  function hasCheckboxLike(cell) {
    if (!cell) return false;
    if (cell.querySelector && cell.querySelector('input[type="checkbox"], .el-checkbox, .el-checkbox__input')) {
      return true;
    }
    if (cell.classList && (cell.classList.contains('el-table-column--selection') || cell.classList.contains('el-checkbox') || cell.classList.contains('el-checkbox__input'))) {
      return true;
    }
    return false;
  }

  /**
   * 対象テーブルの形状・列構成を厳密に検証する (REMARK-TABLE-02)
   */
  function validateTargetTable(table, screen, headerTable, bodyTable) {
    if (!table || !headerTable || !bodyTable) return false;
    var normScreen = normalizePath(screen).toLowerCase();
    if (normScreen !== '/users' && normScreen !== '/vehicles') {
      return false;
    }

    // 自前テーブルは除外
    if (table.getAttribute('data-dbsext-table') === 'custom' ||
        table.getAttribute('data-dbsext-vp-table') ||
        table.getAttribute('data-dbsext-beacons-table')) {
      return false;
    }

    // header / body の colgroup がそれぞれちょうど1つ存在すること (REMARK-TABLE-02)
    var headerColgroups = headerTable.querySelectorAll('colgroup');
    var bodyColgroups = bodyTable.querySelectorAll('colgroup');
    if (headerColgroups.length !== 1 || bodyColgroups.length !== 1) {
      return false;
    }

    var headerRows = headerTable.querySelectorAll('thead tr, tr');
    if (headerRows.length !== 1) return false;
    var headerThs = headerRows[0].children;
    var colCount = headerThs.length;
    if (colCount === 0) return false;

    var headerCols = headerTable.querySelectorAll('colgroup col');
    var bodyCols = bodyTable.querySelectorAll('colgroup col');
    if (headerCols.length !== colCount || bodyCols.length !== colCount) {
      return false; // colgroup の欠落・不一致・重複
    }

    var allBodyRows = bodyTable.querySelectorAll('tbody tr');
    // 行数0件は未定義・適用対象外として拒否 (REMARK-TABLE-01: 真の no-op)
    if (allBodyRows.length === 0) {
      return false;
    }
    // 全 body 行の列数を検証（途中の行の不一致も拒否）
    for (var r = 0; r < allBodyRows.length; r++) {
      if (allBodyRows[r].children.length !== colCount) {
        return false;
      }
    }

    var headerTitles = [];
    var emptyHeaderCount = 0;
    for (var i = 0; i < colCount; i++) {
      var title = headerName(headerThs[i]);
      headerTitles.push(title);
      if (title === '') {
        emptyHeaderCount++;
      }
    }

    if (normScreen === '/users') {
      if (colCount !== EXPECTED_USERS_COLUMNS.length) return false;
      if (emptyHeaderCount !== 0) return false; // /users はチェックボックス列なし・空見出しなし
      // チェックボックス要素・クラスが header / body に一切存在しないこと
      for (var uTh = 0; uTh < colCount; uTh++) {
        if (hasCheckboxLike(headerThs[uTh])) return false;
      }
      for (var uRow = 0; uRow < allBodyRows.length; uRow++) {
        for (var uTd = 0; uTd < colCount; uTd++) {
          if (hasCheckboxLike(allBodyRows[uRow].children[uTd])) return false;
        }
      }
      // 期待列の照合
      for (var u = 0; u < EXPECTED_USERS_COLUMNS.length; u++) {
        if (headerTitles[u] !== EXPECTED_USERS_COLUMNS[u]) return false;
      }
      return true;
    }

    if (normScreen === '/vehicles') {
      var summaryColumnIndices = [];
      for (var summaryIdx = 0; summaryIdx < colCount; summaryIdx++) {
        if (headerThs[summaryIdx].getAttribute && headerThs[summaryIdx].getAttribute('data-dbsext-user-summary-th') === '1') {
          summaryColumnIndices.push(summaryIdx);
        }
      }
      if (summaryColumnIndices.length !== 0 && summaryColumnIndices.length !== 2) return false;
      if (summaryColumnIndices.length === 2) {
        var userIndex = headerTitles.indexOf('ユーザ識別番号');
        if (summaryColumnIndices[0] !== userIndex + 1 || summaryColumnIndices[1] !== userIndex + 2) return false;
        if (headerTitles[summaryColumnIndices[0]] !== '会員区分' || headerTitles[summaryColumnIndices[1]] !== 'ユーザーID') return false;
        for (var summaryRow = 0; summaryRow < allBodyRows.length; summaryRow++) {
          for (var summaryCol = 0; summaryCol < summaryColumnIndices.length; summaryCol++) {
            var summaryCell = allBodyRows[summaryRow].children[summaryColumnIndices[summaryCol]];
            if (!summaryCell || !summaryCell.getAttribute || summaryCell.getAttribute('data-dbsext-user-summary-td') !== '1') return false;
          }
        }
      }
      if (colCount !== EXPECTED_VEHICLES_COLUMNS.length + summaryColumnIndices.length) return false;
      if (emptyHeaderCount !== 1 || headerTitles[0] !== '') return false; // /vehicles は先頭にチェックボックス1列のみ空見出し
      var firstThCb = hasCheckboxLike(headerThs[0]);
      if (!firstThCb) return false;
      // 全ての body 行の先頭列に実チェックボックスが存在すること (REMARK-TABLE-02)
      for (var vRow0 = 0; vRow0 < allBodyRows.length; vRow0++) {
        if (!hasCheckboxLike(allBodyRows[vRow0].children[0])) {
          return false;
        }
      }
      // 2列目以降にチェックボックスが存在しないこと (REMARK-TABLE-02)
      for (var vTh = 1; vTh < colCount; vTh++) {
        if (hasCheckboxLike(headerThs[vTh])) return false;
      }
      for (var vRow = 0; vRow < allBodyRows.length; vRow++) {
        for (var vTd = 1; vTd < colCount; vTd++) {
          if (hasCheckboxLike(allBodyRows[vRow].children[vTd])) return false;
        }
      }
      // 期待列の照合
      var expectedIndex = 1;
      for (var v = 1; v < EXPECTED_VEHICLES_COLUMNS.length; v++) {
        while (summaryColumnIndices.indexOf(expectedIndex) !== -1) expectedIndex++;
        if (headerTitles[expectedIndex] !== EXPECTED_VEHICLES_COLUMNS[v]) return false;
        expectedIndex++;
      }
      return true;
    }

    return false;
  }

  function getRecommendedColWidth(screen, colIndex, headerTitle) {
    var recs = getStaticRecommendations(screen);
    if (!recs) return null;
    if (headerTitle && typeof recs[headerTitle] === 'number') {
      return recs[headerTitle];
    }
    if (colIndex === 0 && typeof recs[''] === 'number') {
      return recs[''];
    }
    return null;
  }

  /**
   * 明示された幅だけを安全に数値化する。
   * clientWidth / offsetWidth / getComputedStyle 等のレイアウト測定APIは一切使用しない。
   * 300junk や 300% は元幅として採用せず、読めない場合は null（fail-closed）にする。
   */
  function parseExplicitWidth(value, allowUnitless) {
    if (typeof value === 'number') {
      return isFinite(value) && value > 0 ? value : null;
    }
    if (value === undefined || value === null) return null;
    var text = String(value).trim();
    var match = /^([0-9]+(?:\.[0-9]+)?)(px)?$/i.exec(text);
    if (!match || (!match[2] && !allowUnitless)) return null;
    var number = Number(match[1]);
    return isFinite(number) && number > 0 ? number : null;
  }

  function readExplicitWidth(el) {
    if (!el) return null;

    if (el._dbsextOrigStyles && el._dbsextOrigStyles['width']) {
      var backedUp = parseExplicitWidth(el._dbsextOrigStyles['width'].val, false);
      if (backedUp !== null) return backedUp;
    }

    if (typeof el.getAttribute === 'function') {
      var originalAttr = parseExplicitWidth(el.getAttribute('data-dbsext-orig-width'), true);
      if (originalAttr !== null) return originalAttr;

      // HTML の width 属性は単位なし数値または px を受け入れる。% は除外する。
      var widthAttr = parseExplicitWidth(el.getAttribute('width'), true);
      if (widthAttr !== null) return widthAttr;
    }

    if (el.style) {
      var styleWidth = '';
      if (typeof el.style.getPropertyValue === 'function') {
        styleWidth = el.style.getPropertyValue('width') || '';
      } else {
        styleWidth = el.style.width || '';
      }
      var explicitStyle = parseExplicitWidth(styleWidth, false);
      if (explicitStyle !== null) return explicitStyle;
    }

    return null;
  }

  /**
   * col または th から明示された元幅（px数値）を読む。
   * col を優先し、列幅が無い場合だけ th の明示幅へフォールバックする。
   */
  function getExplicitColWidth(col, th) {
    var colWidth = readExplicitWidth(col);
    return colWidth !== null ? colWidth : readExplicitWidth(th);
  }

  function backupOriginalStyle(el, prop) {
    if (!el || !el.style) return;
    if (!el._dbsextOrigStyles) el._dbsextOrigStyles = {};
    if (el._dbsextOrigStyles[prop] === undefined) {
      var val = '';
      var prio = '';
      if (typeof el.style.getPropertyValue === 'function') {
        val = el.style.getPropertyValue(prop) || '';
      } else {
        var camel = prop === 'min-width' ? 'minWidth' : (prop === 'max-width' ? 'maxWidth' : prop);
        val = el.style[camel] || '';
      }
      if (typeof el.style.getPropertyPriority === 'function') {
        prio = el.style.getPropertyPriority(prop) || '';
      }
      el._dbsextOrigStyles[prop] = { val: val, prio: prio };
    }
  }

  function restoreOriginalStyle(el, prop) {
    if (!el || !el.style || !el._dbsextOrigStyles) return;
    var orig = el._dbsextOrigStyles[prop];
    if (orig) {
      if (orig.val) {
        if (typeof el.style.setProperty === 'function') {
          el.style.setProperty(prop, orig.val, orig.prio);
        } else {
          var camel = prop === 'min-width' ? 'minWidth' : (prop === 'max-width' ? 'maxWidth' : prop);
          el.style[camel] = orig.val;
        }
      } else {
        if (typeof el.style.removeProperty === 'function') {
          el.style.removeProperty(prop);
        } else {
          var cName = prop === 'min-width' ? 'minWidth' : (prop === 'max-width' ? 'maxWidth' : prop);
          delete el.style[cName];
        }
      }
      delete el._dbsextOrigStyles[prop];
    }
  }

  function restoreWidthStyles(el) {
    if (!el) return;
    restoreOriginalStyle(el, 'width');
    restoreOriginalStyle(el, 'min-width');
    restoreOriginalStyle(el, 'max-width');
  }

  /**
   * 推奨幅を、対象要素自身の明示元幅が推奨値より大きい場合だけ適用する。
   * 要素自身の元幅が不明、同値、または小さい場合は元スタイルへ戻すため、
   * どの要素にも幅を広げる書き込みをしない。
   */
  function applyShrinkOnlyWidth(el, targetWidth, inheritedColumnWidth) {
    if (!el || !el.style || !(targetWidth > 0)) return;
    var explicitWidth = readExplicitWidth(el);
    // th/td に個別の幅指定が無い場合は、同じ列の col 幅を元幅として扱う。
    // 逆に col 幅も不明なら fail-closed とし、要素へ幅を書き込まない。
    if (explicitWidth === null && inheritedColumnWidth !== null && inheritedColumnWidth !== undefined) {
      explicitWidth = inheritedColumnWidth;
    }
    if (explicitWidth === null || explicitWidth <= targetWidth) {
      restoreWidthStyles(el);
      return;
    }

    var widthString = targetWidth + 'px';
    backupOriginalStyle(el, 'width');
    backupOriginalStyle(el, 'min-width');
    backupOriginalStyle(el, 'max-width');
    el.style.setProperty('width', widthString, 'important');
    el.style.setProperty('min-width', widthString, 'important');
    el.style.setProperty('max-width', widthString, 'important');
  }

  /**
   * 単一テーブルの列幅・操作列表示の適用（静的CSS方式・表全体幅設定なし・真のno-op・縮小専用）
   */
  function applyTableWidths(table, actionIndices, showActionCols, autoFitEnabled) {
    if (!table) return;

    var headerTable = table.querySelector('table.el-table__header');
    var bodyTable = table.querySelector('table.el-table__body');
    if (!headerTable || !bodyTable) return;

    var screen = getScreen();
    var isMultiHeader = isMultiRowOrSpanHeader(headerTable);
    if (isMultiHeader) return;

    var isValidTarget = validateTargetTable(table, screen, headerTable, bodyTable);
    var hasExistingStaticWidths = !!table._dbsextStaticWidthsApplied;
    var allBodyRows = bodyTable.querySelectorAll('tbody tr');
    var isRowCountValid = allBodyRows.length > 0;

    // 未知表・不正形状・0行・未適用表には一切触らない（真の no-op: REMARK-TABLE-01）
    if (!isValidTarget) {
      return;
    }

    var headerCols = headerTable.querySelectorAll('colgroup col');
    var bodyCols = bodyTable.querySelectorAll('colgroup col');
    var headerRows = headerTable.querySelectorAll('thead tr, tr');
    var headerThs = headerRows.length > 0 ? headerRows[0].children : [];
    var colCount = headerCols.length;
    if (colCount === 0) return;

    var canApplyStaticWidths = autoFitEnabled && isValidTarget && isRowCountValid;

    // 1. 操作列の表示/非表示 (display: none) および旧オートフィット幅の安全な解除 (REMARK-M2-MIGRATION)
    if (isValidTarget) {
      var isActionHidden = function (idx) {
        if (showActionCols) return false;
        for (var k = 0; k < actionIndices.length; k++) {
          if (actionIndices[k] === idx) return true;
        }
        return false;
      };

      for (var i = 0; i < colCount; i++) {
        var isActionCol = false;
        for (var a = 0; a < actionIndices.length; a++) {
          if (actionIndices[a] === i) {
            isActionCol = true;
            break;
          }
        }

        var hidden = isActionHidden(i);

        if (headerCols[i]) {
          if (hidden) {
            headerCols[i].style.setProperty('display', 'none', 'important');
          } else if (headerCols[i].style && headerCols[i].style.display === 'none') {
            headerCols[i].style.removeProperty('display');
          }
          // REMARK-M2-MIGRATION: 由来が判定できる旧オートフィットの幅のみを復元・解除
          if (isActionCol && !hidden) {
            if (headerCols[i].hasAttribute && headerCols[i].hasAttribute('data-dbsext-orig-width')) {
              var origW = headerCols[i].getAttribute('data-dbsext-orig-width');
              if (origW) {
                headerCols[i].setAttribute('width', origW);
                if (headerCols[i].style) headerCols[i].style.width = origW;
              } else {
                headerCols[i].removeAttribute('width');
                if (headerCols[i].style) headerCols[i].style.removeProperty('width');
              }
              headerCols[i].removeAttribute('data-dbsext-orig-width');
            } else if (headerCols[i].hasAttribute && headerCols[i].hasAttribute('data-dbsext-autofit-orig-style')) {
              headerCols[i].removeAttribute('width');
              if (headerCols[i].style) headerCols[i].style.removeProperty('width');
              headerCols[i].removeAttribute('data-dbsext-autofit-orig-style');
            }
          }
        }

        if (bodyCols[i]) {
          if (hidden) {
            bodyCols[i].style.setProperty('display', 'none', 'important');
          } else if (bodyCols[i].style && bodyCols[i].style.display === 'none') {
            bodyCols[i].style.removeProperty('display');
          }
          if (isActionCol && !hidden) {
            if (bodyCols[i].hasAttribute && bodyCols[i].hasAttribute('data-dbsext-orig-width')) {
              var origBw = bodyCols[i].getAttribute('data-dbsext-orig-width');
              if (origBw) {
                bodyCols[i].setAttribute('width', origBw);
                if (bodyCols[i].style) bodyCols[i].style.width = origBw;
              } else {
                bodyCols[i].removeAttribute('width');
                if (bodyCols[i].style) bodyCols[i].style.removeProperty('width');
              }
              bodyCols[i].removeAttribute('data-dbsext-orig-width');
            } else if (bodyCols[i].hasAttribute && bodyCols[i].hasAttribute('data-dbsext-autofit-orig-style')) {
              bodyCols[i].removeAttribute('width');
              if (bodyCols[i].style) bodyCols[i].style.removeProperty('width');
              bodyCols[i].removeAttribute('data-dbsext-autofit-orig-style');
            }
          }
        }

        if (headerThs[i]) {
          if (hidden) {
            headerThs[i].style.setProperty('display', 'none', 'important');
          } else if (headerThs[i].style && headerThs[i].style.display === 'none') {
            headerThs[i].style.removeProperty('display');
          }
        }

        for (var vr = 0; vr < allBodyRows.length; vr++) {
          var td = allBodyRows[vr].children[i];
          if (td) {
            if (hidden) {
              td.style.setProperty('display', 'none', 'important');
            } else if (td.style && td.style.display === 'none') {
              td.style.removeProperty('display');
            }
          }
        }
      }
    }

    // 2. 静的推奨幅の適用（明示された元幅より狭める場合のみ縮小）または元値復元
    if (canApplyStaticWidths) {
      table._dbsextStaticWidthsApplied = true;

      for (var c = 0; c < colCount; c++) {
        if (actionIndices.indexOf(c) !== -1 && !showActionCols) {
          continue;
        }

        var th = headerThs[c];
        var thTitle = headerName(th);
        var targetWidth = getRecommendedColWidth(screen, c, thTitle);
        // 推奨値は各要素自身の明示元幅と比較する。col だけでなく body col / th / td
        // も個別に判定し、元幅が推奨値以下の要素を targetWidth へ広げない。
        if (targetWidth !== null && targetWidth > 0) {
          var headerColumnWidth = getExplicitColWidth(headerCols[c], th);
          var bodyColumnWidth = readExplicitWidth(bodyCols[c]);
          var isUserSummaryCol = headerCols[c] && headerCols[c].getAttribute &&
            headerCols[c].getAttribute('data-dbsext-user-summary-col');
          // user-summaryが追加したcolは専用の固定幅を持つため、既存表向けの
          // shrink-only復元処理で幅を消さない。
          if (!isUserSummaryCol) {
            applyShrinkOnlyWidth(headerCols[c], targetWidth);
            applyShrinkOnlyWidth(bodyCols[c], targetWidth);
          }
          applyShrinkOnlyWidth(th, targetWidth, headerColumnWidth);
          for (var cellIdx = 0; cellIdx < allBodyRows.length; cellIdx++) {
            applyShrinkOnlyWidth(allBodyRows[cellIdx].children[c], targetWidth, bodyColumnWidth);
          }
        }
      }
    } else if (hasExistingStaticWidths && !autoFitEnabled) {
      // 過去に本モジュールが適用した表で、推奨幅がOFFにされた場合のみ元値へ復元 (REMARK-TABLE-01)
      table._dbsextStaticWidthsApplied = false;

      for (var rIdx = 0; rIdx < colCount; rIdx++) {
        if (headerCols[rIdx]) {
          restoreOriginalStyle(headerCols[rIdx], 'width');
          restoreOriginalStyle(headerCols[rIdx], 'min-width');
          restoreOriginalStyle(headerCols[rIdx], 'max-width');
        }
        if (bodyCols[rIdx]) {
          restoreOriginalStyle(bodyCols[rIdx], 'width');
          restoreOriginalStyle(bodyCols[rIdx], 'min-width');
          restoreOriginalStyle(bodyCols[rIdx], 'max-width');
        }
        if (headerThs[rIdx]) {
          restoreOriginalStyle(headerThs[rIdx], 'width');
          restoreOriginalStyle(headerThs[rIdx], 'min-width');
          restoreOriginalStyle(headerThs[rIdx], 'max-width');
        }
        for (var clrIdxAll = 0; clrIdxAll < allBodyRows.length; clrIdxAll++) {
          var clrTdAll = allBodyRows[clrIdxAll].children[rIdx];
          if (clrTdAll) {
            restoreOriginalStyle(clrTdAll, 'width');
            restoreOriginalStyle(clrTdAll, 'min-width');
            restoreOriginalStyle(clrTdAll, 'max-width');
          }
        }
      }
    }
  }

  function findExistingToggleUI(table) {
    if (!table) return null;
    if (table._dbsextToggleUI && table._dbsextToggleUI.parentNode) {
      return table._dbsextToggleUI;
    }
    if (table.previousElementSibling && table.previousElementSibling.hasAttribute && table.previousElementSibling.hasAttribute(UI_CONTAINER_ATTR)) {
      return table.previousElementSibling;
    }
    if (table.parentNode && table.parentNode.children) {
      var children = table.parentNode.children;
      var idx = children.indexOf ? children.indexOf(table) : -1;
      if (idx === -1) {
        for (var c = 0; c < children.length; c++) {
          if (children[c] === table) { idx = c; break; }
        }
      }
      if (idx > 0 && children[idx - 1].hasAttribute && children[idx - 1].hasAttribute(UI_CONTAINER_ATTR)) {
        return children[idx - 1];
      }
    }
    return null;
  }

  /**
   * 表上部にトグルバー（操作列たたむ / 推奨列幅）を設置
   */
  function ensureToggleUI(table, showActionCols, autoFitEnabled, hasActionCols, isTargetScreen) {
    if (!table || !table.parentNode) return;

    var existing = findExistingToggleUI(table);
    if (existing) {
      var actionInput = existing.querySelector('[' + TOGGLE_INPUT_ATTR + ']');
      if (actionInput) {
        actionInput.checked = !showActionCols; // チェック = たたむ
      }
      var autoFitInput = existing.querySelector('[' + AUTOFIT_TOGGLE_ATTR + ']');
      if (autoFitInput) {
        autoFitInput.checked = !!autoFitEnabled;
      }
      return;
    }

    // 対象画面でない、かつ操作列もない場合はトグルバー自体を不要とする
    if (!isTargetScreen && !hasActionCols) return;

    var bar = document.createElement('div');
    bar.setAttribute(UI_CONTAINER_ATTR, '1');
    bar.style.cssText =
      'display:flex; align-items:center; justify-content:flex-end; gap:16px; padding:4px 8px; margin-bottom:4px; font-size:13px;';

    // 1. 推奨列幅トグル（対象画面のみ表示）
    if (isTargetScreen) {
      var autoFitLabel = document.createElement('label');
      autoFitLabel.style.cssText =
        'display:inline-flex; align-items:center; cursor:pointer; color:#303133; font-weight:500; user-select:none;';

      var autoFitCheckbox = document.createElement('input');
      autoFitCheckbox.type = 'checkbox';
      autoFitCheckbox.setAttribute(AUTOFIT_TOGGLE_ATTR, '1');
      autoFitCheckbox.checked = !!autoFitEnabled;
      autoFitCheckbox.style.cssText =
        'margin-right:6px; cursor:pointer; accent-color:#0b5cab; width:15px; height:15px;';

      autoFitCheckbox.addEventListener('change', function () {
        var currentScreen = getScreen();
        var newAutoFit = autoFitCheckbox.checked;
        saveAutoFitState(currentScreen, newAutoFit);
        var currentShow = loadToggleState(currentScreen);
        reapplyCurrentScreen(currentShow, newAutoFit);
      });

      var autoFitSpan = document.createElement('span');
      autoFitSpan.textContent = '推奨列幅';

      autoFitLabel.appendChild(autoFitCheckbox);
      autoFitLabel.appendChild(autoFitSpan);
      bar.appendChild(autoFitLabel);
    }

    // 2. 操作列トグル（操作列がある場合のみ表示）
    if (hasActionCols) {
      var actionLabel = document.createElement('label');
      actionLabel.style.cssText =
        'display:inline-flex; align-items:center; cursor:pointer; color:#303133; font-weight:500; user-select:none;';

      var actionCheckbox = document.createElement('input');
      actionCheckbox.type = 'checkbox';
      actionCheckbox.setAttribute(TOGGLE_INPUT_ATTR, '1');
      actionCheckbox.checked = !showActionCols; // チェック = たたむ
      actionCheckbox.style.cssText =
        'margin-right:6px; cursor:pointer; accent-color:#0b5cab; width:15px; height:15px;';

      actionCheckbox.addEventListener('change', function () {
        var currentScreen = getScreen();
        var newShow = !actionCheckbox.checked;
        saveToggleState(currentScreen, newShow);
        var currentAutoFit = loadAutoFitState(currentScreen);
        reapplyCurrentScreen(newShow, currentAutoFit);
      });

      var actionSpan = document.createElement('span');
      actionSpan.textContent = '操作列をたたむ';

      actionLabel.appendChild(actionCheckbox);
      actionLabel.appendChild(actionSpan);
      bar.appendChild(actionLabel);
    }

    table._dbsextToggleUI = bar;
    table.parentNode.insertBefore(bar, table);
  }

  /**
   * 拡張が付与した dbsext-sticky-right クラスを安全に除去する。
   * ポータル自身が最初から持っていたクラスは触らず、拡張自身が付与した要素（所有権記録）のみ除去する。
   * 未知の表（一度も sticky を付与していない表）に対しては DOM を一切触らない（真の no-op: REMARK-W2R2-02）。
   */
  function cleanupStickyRight(table) {
    if (!table) return;
    if (table._dbsextStickyOwnedElements) {
      var owned = table._dbsextStickyOwnedElements;
      for (var i = 0; i < owned.length; i++) {
        var el = owned[i];
        if (el && el.classList && typeof el.classList.remove === 'function') {
          el.classList.remove('dbsext-sticky-right');
        }
      }
    }
    delete table._dbsextStickyOwnedElements;
    delete table._dbsextStickyElements;
    delete table._dbsextStickyApplied;
  }

  function clearSelectionMarker(table) {
    if (!table) return;
    if (table.classList && typeof table.classList.remove === 'function') {
      table.classList.remove('dbsext-has-selection');
    }
    if (typeof table.removeAttribute === 'function') {
      table.removeAttribute('data-dbsext-has-selection');
    }
  }

  function setSelectionMarker(table, hasSelectionCol) {
    if (!table) return;
    if (hasSelectionCol) {
      if (table.classList && typeof table.classList.add === 'function') {
        table.classList.add('dbsext-has-selection');
      }
      if (typeof table.setAttribute === 'function') {
        table.setAttribute('data-dbsext-has-selection', '1');
      }
    } else {
      clearSelectionMarker(table);
    }
  }

  function processSingleTable(table, show, fit) {
    if (!table) return;
    if (table.getAttribute('data-dbsext-table') === 'custom' ||
        table.getAttribute('data-dbsext-vp-table') ||
        table.getAttribute('data-dbsext-beacons-table')) {
      clearSelectionMarker(table);
      return;
    }

    var headerTable = table.querySelector('table.el-table__header');
    var bodyTable = table.querySelector('table.el-table__body');
    if (!headerTable || !bodyTable) {
      clearSelectionMarker(table);
      cleanupStickyRight(table);
      return;
    }

    var screen = getScreen();
    var isMultiHeader = isMultiRowOrSpanHeader(headerTable);
    if (isMultiHeader) {
      clearSelectionMarker(table);
      cleanupStickyRight(table);
      return;
    }

    var isValidTarget = validateTargetTable(table, screen, headerTable, bodyTable);
    // 未知表・不正形状・0行・多段ヘッダのテーブルに対しては DOM / UI / refresh を一切触らない（真の no-op: REMARK-TABLE-01）
    // ただし過去に拡張が class を付与していた場合は、自前 sticky class のみ安全にクリーンアップする (REMARK-W2R2-02)
    if (!isValidTarget) {
      clearSelectionMarker(table);
      cleanupStickyRight(table);
      return;
    }

    var actionIndices = findActionColumnIndices(headerTable);
    var hasActionCols = actionIndices.length > 0;

    ensureToggleUI(
      table,
      show,
      fit,
      hasActionCols,
      true
    );

    var existingUI = findExistingToggleUI(table);
    if (existingUI) {
      var aIn = existingUI.querySelector('[' + TOGGLE_INPUT_ATTR + ']');
      if (aIn) aIn.checked = !show;
      var afIn = existingUI.querySelector('[' + AUTOFIT_TOGGLE_ATTR + ']');
      if (afIn) afIn.checked = !!fit;
    }

    var headerRows = headerTable.querySelectorAll('thead tr, tr');
    var firstTh = (headerRows.length > 0 && headerRows[0].children.length > 0) ? headerRows[0].children[0] : null;
    var hasSelectionCol = hasCheckboxLike(firstTh);
    setSelectionMarker(table, hasSelectionCol);

    applyTableWidths(table, actionIndices, show, fit);
    applyStickyRight(table, screen, headerTable, bodyTable);

    // 実際に幅や操作列の変更・復元を行ったテーブルに対してのみ refresh を呼ぶ (REMARK-TABLE-01)
    if (D.tableWrap && typeof D.tableWrap.refresh === 'function') {
      D.tableWrap.refresh(table);
    }
  }

  /**
   * /users 画面で「利用明細」列を右端 sticky に設定する自前クラスを付与 (W2)
   */
  function applyStickyRight(table, screen, headerTable, bodyTable) {
    if (!table) return;
    if (!headerTable || !bodyTable) {
      cleanupStickyRight(table);
      return;
    }
    var normScreen = normalizePath(screen).toLowerCase();
    if (normScreen !== '/users') {
      cleanupStickyRight(table);
      return;
    }

    var headerRows = headerTable.querySelectorAll('thead tr, tr');
    if (headerRows.length !== 1) {
      cleanupStickyRight(table);
      return;
    }
    var headerThs = headerRows[0].children;
    var colCount = headerThs.length;
    if (colCount === 0) {
      cleanupStickyRight(table);
      return;
    }

    var matchIndices = [];
    for (var i = 0; i < colCount; i++) {
      if (headerName(headerThs[i]) === '利用明細') {
        matchIndices.push(i);
      }
    }

    // 見出し「利用明細」が一意でない場合は cleanup して no-op (fail-closed)
    if (matchIndices.length !== 1) {
      cleanupStickyRight(table);
      return;
    }
    var stickyIdx = matchIndices[0];

    var allBodyRows = bodyTable.querySelectorAll('tbody tr');
    if (allBodyRows.length === 0) {
      cleanupStickyRight(table);
      return;
    }

    // headerTh および全 body 行の同 index cell が存在することを検証
    if (!headerThs[stickyIdx]) {
      cleanupStickyRight(table);
      return;
    }
    for (var r = 0; r < allBodyRows.length; r++) {
      if (!allBodyRows[r].children || !allBodyRows[r].children[stickyIdx]) {
        cleanupStickyRight(table);
        return;
      }
    }

    var targetElements = [];
    targetElements.push(headerThs[stickyIdx]);
    for (var br = 0; br < allBodyRows.length; br++) {
      targetElements.push(allBodyRows[br].children[stickyIdx]);
    }

    // 以前拡張が付与した要素 (owned) のうち、今回対象外となった要素があれば class 除去
    var previousOwned = table._dbsextStickyOwnedElements || [];
    var nextOwned = [];
    for (var o = 0; o < previousOwned.length; o++) {
      var oldEl = previousOwned[o];
      if (targetElements.indexOf(oldEl) === -1) {
        if (oldEl && oldEl.classList && typeof oldEl.classList.remove === 'function') {
          oldEl.classList.remove('dbsext-sticky-right');
        }
      } else {
        nextOwned.push(oldEl);
      }
    }

    // 今回の対象要素に class 付与（元から class を持っていた要素は owned に含めず、持っていなかった要素のみ add して owned に記録）
    for (var t = 0; t < targetElements.length; t++) {
      var targetEl = targetElements[t];
      if (targetEl && targetEl.classList) {
        if (!targetEl.classList.contains('dbsext-sticky-right')) {
          if (typeof targetEl.classList.add === 'function') {
            targetEl.classList.add('dbsext-sticky-right');
          }
          nextOwned.push(targetEl);
        }
      }
    }

    table._dbsextStickyOwnedElements = nextOwned;
    table._dbsextStickyElements = targetElements;
    table._dbsextStickyApplied = true;
  }

  function reapplyCurrentScreen(overrideShow, overrideAutoFit) {
    if (typeof document === 'undefined') return;
    var currentScreen = getScreen();
    var show = (typeof overrideShow === 'boolean') ? overrideShow : loadToggleState(currentScreen);
    var fit = (typeof overrideAutoFit === 'boolean') ? overrideAutoFit : loadAutoFitState(currentScreen);

    var tables = document.querySelectorAll('.el-table');
    if (!tables || tables.length === 0) return;

    for (var t = 0; t < tables.length; t++) {
      processSingleTable(tables[t], show, fit);
    }
  }

  var isApplying = false;

  D.tableColumns = {
    ACTION_COLUMNS: ACTION_COLUMNS,
    STATIC_COLUMN_RECOMMENDATIONS: STATIC_COLUMN_RECOMMENDATIONS,
    STORAGE_FEATURE: STORAGE_FEATURE,
    STORAGE_FEATURE_AUTOFIT: STORAGE_FEATURE_AUTOFIT,

    apply: function () {
      if (typeof document === 'undefined') return;
      if (isApplying) return;
      isApplying = true;

      try {
        var screen = getScreen();
        var tables = document.querySelectorAll('.el-table');
        if (!tables || tables.length === 0) return;

        var showActionCols = loadToggleState(screen);
        var autoFitEnabled = loadAutoFitState(screen);

        for (var t = 0; t < tables.length; t++) {
          processSingleTable(tables[t], showActionCols, autoFitEnabled);
        }
      } finally {
        isApplying = false;
      }
    },

    /**
     * 「オリジナルに戻す」表示専用。保存済みの表示設定は変えず、
     * 一時的に全列表示・静的列幅OFFの純正状態へ戻す。
     */
    peekShowAll: function () {
      if (typeof document === 'undefined') return;
      var tables = document.querySelectorAll ? document.querySelectorAll('.el-table') : [];
      for (var i = 0; i < tables.length; i++) {
        var table = tables[i];
        if (table.getAttribute('data-dbsext-table') === 'custom' ||
            table.getAttribute('data-dbsext-vp-table') ||
            table.getAttribute('data-dbsext-beacons-table')) {
          continue;
        }
        var headerTable = table.querySelector('table.el-table__header');
        var actionIndices = findActionColumnIndices(headerTable);
        applyTableWidths(table, actionIndices, true, false);
      }
    },

    /** 「オリジナルに戻す」を解除し、保存済みの最新表示設定へ戻す */
    peekRestore: function () {
      reapplyCurrentScreen();
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT テーブルツール（並べ替え・絞り込み）モジュール
 *
 * **ポータル表むけのアダプタである。** 判定ロジック（並び順・絞り込み・見出しUI）は
 * `table-kit` が持ち、ここは「ポータルのDOMをどう動かすか」だけを担う。
 *
 *   並べ替え … 既存の <tr> を appendChild で並べ直す
 *   絞り込み … display:none で隠す
 *
 * **行を作り直してはいけない。** 行の中にはポータル（Vue）のイベントハンドラを持つ
 * 操作ボタン（解錠・再配置・メンテナンス）が入っており、作り直すと壊れる。
 * 契約§6「ポータルの既存DOMを削除・移動しない」。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var tableStates = {};
  // 「オリジナルに戻す」表示中に、apply() が対象にした表を覚えておく
  var lastProcessed = [];
  var SORT_ROW_ATTR = 'data-dbsext-table-sort-row';

  function kit() {
    return D.tableKit;
  }

  function hasActiveFilter(state) {
    return kit().hasAnyCondition(state.conditions);
  }

  function rowCheckbox(row) {
    return row && row.querySelector ? row.querySelector('input[type=checkbox]') : null;
  }

  function isVehicleSelectionHeader(pathname, colIndex, th) {
    if (!/^\/vehicles\/?$/.test(pathname || '') || colIndex !== 0 || !th || typeof th.querySelector !== 'function') {
      return false;
    }
    return !!th.querySelector('input[type=checkbox], .el-checkbox, .el-checkbox__input');
  }

  function removeOwnedHeaderControls(th, state, colIndex) {
    var controls = th && th.__dbsextControls;
    if (controls) {
      var owned = [controls.sortEl, controls.filterWrap];
      for (var i = 0; i < owned.length; i++) {
        var node = owned[i];
        if (node && node.parentNode === th && typeof th.removeChild === 'function') {
          th.removeChild(node); // dbsext:own-ui
        }
      }
      th.__dbsextControls = null;
    }
    if (state && state.conditions) state.conditions[colIndex] = null;
    if (state && state.sortColIndex === colIndex) {
      state.sortColIndex = null;
      state.sortOrder = null;
    }
  }

  function setRowChecked(row, checked) {
    var input = rowCheckbox(row);
    if (!input || !!input.checked === checked) return;
    // checked を直接書くだけでは Element Plus の選択モデルへ伝わらない。
    // ネイティブ click でポータル自身の変更処理を通す（選択状態だけ。更新通信は発生しない）。
    input.click();
  }

  /** フィルタで非表示になった行を選択対象から外す */
  function deselectHiddenRows(table) {
    var rows = table.querySelectorAll('table.el-table__body tbody tr');
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].style.display === 'none') setRowChecked(rows[i], false);
    }
  }

  /**
   * 見出しの全選択を、フィルタで表示中の行だけへ限定する。
   * フィルタ無しではポータル標準の全選択をそのまま使う。
   */
  function hookVisibleSelectAll(table, state) {
    var headerTable = table.querySelector('table.el-table__header');
    if (!headerTable) return;
    var master = headerTable.querySelector('input[type=checkbox]');
    if (!master || master.__dbsextVisibleSelectHooked) return;
    master.__dbsextVisibleSelectHooked = true;

    master.addEventListener('click', function (event) {
      if (!hasActiveFilter(state)) return;

      // 標準処理に任せると非表示行まで選択されるため、フィルタ中だけ横取りする。
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();

      var rows = table.querySelectorAll('table.el-table__body tbody tr');
      var visible = [];
      var allVisibleChecked = true;
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].style.display === 'none') continue;
        visible.push(rows[i]);
        var input = rowCheckbox(rows[i]);
        if (!input || !input.checked) allVisibleChecked = false;
      }

      var selectVisible = visible.length > 0 && !allVisibleChecked;
      for (var j = 0; j < rows.length; j++) {
        var shouldCheck = rows[j].style.display !== 'none' && selectVisible;
        setRowChecked(rows[j], shouldCheck);
      }

      // Element Plus は全行基準だと「一部選択」と判定するが、ここでは見えている全行が基準。
      // 実 input の表示だけを最後に合わせる（次のポータル再描画時は再度計算される）。
      if (typeof setTimeout === 'function') {
        setTimeout(function () {
          master.checked = selectVisible;
          master.indeterminate = false;
        }, 0);
      }
    }, true);
  }

  function runSuppressed(fn) {
    if (D.core && typeof D.core.runSuppressed === 'function') {
      D.core.runSuppressed('table-tools', fn);
    } else {
      fn();
    }
  }

  /**
   * USER_SCRIPT 経路では、ポータル側の MAIN world が childList を監視している。
   * 既存の tr を appendChild で並べ替える操作は通常の拡張UIではないため、
   * appendChild の MutationRecord が bridge の「ポータル変更」判定に入らないよう
   * 行へ一時的な mark 属性を付ける。
   *
   * 属性は MutationObserver の childList/characterData 監視対象外なので、0ms後に
   * 外しても通知を増やさない。MutationObserver のコールバックは現在のJSスタック
   * 後に実行されるため、コールバックが addedNodes を検査する時点では印が残る。
   */
  function appendSortedRows(tbody, trArray) {
    var marked = [];
    for (var i = 0; i < trArray.length; i++) {
      var row = trArray[i];
      if (!row || typeof row.setAttribute !== 'function') continue;
      var alreadyMarked = typeof row.hasAttribute === 'function' && row.hasAttribute(SORT_ROW_ATTR);
      if (!alreadyMarked) {
        row.setAttribute(SORT_ROW_ATTR, '1');
        marked.push(row);
      }
    }

    var appendRows = function () {
      for (var k = 0; k < trArray.length; k++) {
        tbody.appendChild(trArray[k]);
      }
      return true;
    };

    try {
      if (D.core && typeof D.core.runSuppressed === 'function') {
        // MAIN world bridge の次回通知を、今回の appendChild 移動分として消費する。
        D.core.runSuppressed('table-tools-sort', appendRows, true);
      } else {
        appendRows();
      }
    } finally {
      var clearMarks = function () {
        for (var m = 0; m < marked.length; m++) {
          var markedRow = marked[m];
          if (markedRow && typeof markedRow.removeAttribute === 'function') {
            markedRow.removeAttribute(SORT_ROW_ATTR);
          }
        }
      };
      if (marked.length > 0 && typeof setTimeout === 'function') {
        setTimeout(clearMarks, 0);
      } else {
        clearMarks();
      }
    }
  }

  function applyFilterAndSort(table, state, ths) {
    var bodyTable = table.querySelector('table.el-table__body');
    if (!bodyTable) return;

    var tbody = bodyTable.querySelector('tbody');
    if (!tbody) return;

    var trs = bodyTable.querySelectorAll('tbody tr');
    if (trs.length === 0) return;

    var trArray = Array.prototype.slice.call(trs);

    // 1. 絞り込み処理（判定は table-kit。文字列 / 数値の範囲を同じ入口で扱う）
    var filtering = hasActiveFilter(state);

    for (var i = 0; i < trArray.length; i++) {
      var tr = trArray[i];
      var show = true;
      if (filtering) {
        var cells = tr.children;
        for (var colIdxStr in state.conditions) {
          var cond = state.conditions[colIdxStr];
          if (!cond) continue;
          var colIdx = Number(colIdxStr);
          var cell = cells[colIdx];
          var cellText = cell ? cell.textContent.trim() : '';
          if (!kit().matchesFilter(cellText, cond)) {
            show = false;
            break;
          }
        }
      }
      tr.style.display = show ? '' : 'none';
    }

    // フィルタ変更前に選ばれていた行が隠れた場合も、一括処理の対象へ残さない。
    if (filtering) deselectHiddenRows(table);

    // 2. 並べ替え処理
    if (state.sortColIndex !== null && state.sortColIndex !== undefined) {
      var sortCol = state.sortColIndex;
      var sortOrder = state.sortOrder || 'asc';
      var th = ths[sortCol];
      var colTitle = th ? (th.getAttribute('data-dbsext-orig-title') || th.textContent.trim()) : '';

      // 列全体が数値なら数値として並べる。判定も比較も table-kit に任せる
      var columnValues = [];
      for (var j = 0; j < trArray.length; j++) {
        var tdNode = trArray[j].children[sortCol];
        columnValues.push(tdNode ? tdNode.textContent.trim() : '');
      }
      var sortOpts = {
        columnLabel: colTitle,
        numeric: !kit().isPortColumn(colTitle) && kit().isNumericColumn(columnValues)
      };

      trArray.sort(function (trA, trB) {
        var tdA = trA.children[sortCol];
        var tdB = trB.children[sortCol];
        var res = kit().compare(
          tdA ? tdA.textContent.trim() : '',
          tdB ? tdB.textContent.trim() : '',
          sortOpts
        );
        return sortOrder === 'desc' ? -res : res;
      });

      var currentTrs = tbody.children;
      var needsReorder = false;
      for (var cIdx = 0; cIdx < trArray.length; cIdx++) {
        if (currentTrs[cIdx] !== trArray[cIdx]) {
          needsReorder = true;
          break;
        }
      }
      if (needsReorder) {
        appendSortedRows(tbody, trArray);
      }
    }
  }

  function updateHeaderUI(ths, state) {
    for (var c = 0; c < ths.length; c++) {
      var controls = ths[c].__dbsextControls;
      if (!controls) continue;
      controls.updateSortIndicator(state.sortColIndex === c, state.sortOrder);
      controls.syncFromState(state.conditions[c]);
    }
  }

  function buildPortalHeaderControls(table, state, ths, colIndex, targetTh) {
    var origTitle = targetTh.getAttribute('data-dbsext-orig-title') || targetTh.textContent.trim();
    targetTh.setAttribute('data-dbsext-orig-title', origTitle);

    return kit().buildHeaderControls({
      columnLabel: origTitle,
      sortMode: 'indicator',
      onSort: function () {
        runSuppressed(function () {
          if (state.sortColIndex === colIndex) {
            state.sortOrder = (state.sortOrder === 'asc') ? 'desc' : 'asc';
          } else {
            state.sortColIndex = colIndex;
            state.sortOrder = 'asc';
          }
          updateHeaderUI(ths, state);
          applyFilterAndSort(table, state, ths);
        });
      },
      onFilter: function (condition) {
        runSuppressed(function () {
          state.conditions[colIndex] = condition;
          applyFilterAndSort(table, state, ths);
        });
      }
    });
  }

  /**
   * 表ごとの初回並び替えを決める。
   *
   * 問題申告一覧は「最新申告日時」を初期状態から降順にする。ポート列を
   * 持つ表は従来どおりポート名の昇順、それ以外は未ソートのままにする。
   * 見出しの文言はポータルの版によって単位・補足が付くことがあるため、
   * 完全一致ではなく特徴語で判定する。
   */
  function defaultSortForHeaders(ths) {
    for (var i = 0; i < ths.length; i++) {
      var problemTitle = ths[i].getAttribute('data-dbsext-orig-title') || ths[i].textContent.trim();
      if (problemTitle.indexOf('最新申告日時') !== -1 || problemTitle.indexOf('問題申告日時') !== -1) {
        return { sortColIndex: i, sortOrder: 'desc' };
      }
    }
    for (var j = 0; j < ths.length; j++) {
      var portTitle = ths[j].getAttribute('data-dbsext-orig-title') || ths[j].textContent.trim();
      if (kit().isPortColumn(portTitle)) {
        return { sortColIndex: j, sortOrder: 'asc' };
      }
    }
    return { sortColIndex: null, sortOrder: null };
  }

  D.tableTools = {
    // 互換のため残す。実装は table-kit にある（自前表からも同じ順序を使うため）
    portSortKey: function (name) { return kit().portSortKey(name); },

    // 検証用。DOMを伴うフィルタ／選択連動を実ブラウザ無しでも再現する。
    _applyFilterAndSort: applyFilterAndSort,
    _hookVisibleSelectAll: hookVisibleSelectAll,
    _defaultSortForHeaders: defaultSortForHeaders,
    _isVehicleSelectionHeader: isVehicleSelectionHeader,

    apply: function () {
      if (typeof document === 'undefined') return;

      var tables = document.querySelectorAll('.el-table');
      if (!tables || tables.length === 0) return;

      var pathname = (typeof location !== 'undefined') ? location.pathname : '';
      lastProcessed = [];

      for (var t = 0; t < tables.length; t++) {
        var table = tables[t];
        var headerTable = table.querySelector('table.el-table__header');
        var bodyTable = table.querySelector('table.el-table__body');
        if (!headerTable || !bodyTable) continue;

        var ths = headerTable.querySelectorAll('thead th, th');
        // **行数は見ない。** 行が0件でも列UIはヘッダに付ける。
        // 「先に絞り込み条件を入れてから検索したい」場面で使えないと不便であり、
        // 実機では検索するまで表が空なので、行を待つと一度もUIが付かない。
        if (ths.length === 0) continue;

        var stateKey = pathname + '#' + t;
        if (!tableStates[stateKey]) {
          tableStates[stateKey] = kit().createState();

          // 問題申告日時は最新を先頭、それ以外のポート表はポート名を昇順。
          var defaultSort = defaultSortForHeaders(ths);
          tableStates[stateKey].sortColIndex = defaultSort.sortColIndex;
          tableStates[stateKey].sortOrder = defaultSort.sortOrder;
        }

        var state = tableStates[stateKey];
        hookVisibleSelectAll(table, state);

        if (!table.hasAttribute('data-dbsext-tabled')) {
          table.setAttribute('data-dbsext-tabled', '1');
        }

        for (var c = 0; c < ths.length; c++) {
          var thNode = ths[c];
          // 車両情報の先頭列は純正の行選択チェックボックス専用。
          // 絞り込み入力・並べ替えUIは意味がなくヘッダ高だけを増やすため付けない。
          // 旧remote bundleが既に付けていた場合も、純正checkboxを残して拡張UIだけ除去する。
          if (isVehicleSelectionHeader(pathname, c, thNode)) {
            removeOwnedHeaderControls(thNode, state, c);
            continue;
          }
          var existingControls = thNode.__dbsextControls;
          if (existingControls) {
            var sortAttached = existingControls.sortEl && existingControls.sortEl.parentNode === thNode;
            var filterAttached = existingControls.filterWrap && existingControls.filterWrap.parentNode === thNode;
            if (sortAttached && filterAttached) continue;

            // 部分再描画で片方だけ外れた場合は、残っている側をDOMから外さない。
            // 入力欄が残っていれば、その要素・フォーカス・選択範囲を保ったまま
            // 欠落した sort または filter だけを補充する。
            if (sortAttached || filterAttached) {
              var replacement = buildPortalHeaderControls(table, state, ths, c, thNode);
              if (!sortAttached) {
                thNode.appendChild(replacement.sortEl);
                existingControls.sortEl = replacement.sortEl;
                existingControls.updateSortIndicator = replacement.updateSortIndicator;
              }
              if (!filterAttached) {
                thNode.appendChild(replacement.filterWrap);
                existingControls.filterWrap = replacement.filterWrap;
                existingControls.syncFromState = replacement.syncFromState;
                existingControls.condition = replacement.condition;
                if (!state.conditions[c]) {
                  state.conditions[c] = replacement.condition;
                } else {
                  replacement.syncFromState(state.conditions[c]);
                }
              }
              thNode.__dbsextControls = existingControls;
              continue;
            }

            thNode.__dbsextControls = null;
          }
          (function (colIndex, targetTh) {
            var controls = buildPortalHeaderControls(table, state, ths, colIndex, targetTh);

            // 既定の条件を状態側にも置いておく（種類だけ先に決まる）
            if (!state.conditions[colIndex]) {
              state.conditions[colIndex] = controls.condition;
            } else {
              controls.syncFromState(state.conditions[colIndex]);
            }

            targetTh.__dbsextControls = controls;
            targetTh.appendChild(controls.sortEl);
            targetTh.appendChild(controls.filterWrap);
          })(c, thNode);
        }

        updateHeaderUI(ths, state);
        applyFilterAndSort(table, state, ths);
        lastProcessed.push({ table: table, state: state, ths: ths });
      }
    },

    /**
     * 「オリジナルに戻す」表示専用。並べ替え・絞り込みの**設定は変えず**、
     * 絞り込みで隠れている行だけを一時的にすべて見せる。
     */
    peekShowAll: function () {
      for (var i = 0; i < lastProcessed.length; i++) {
        var rows = lastProcessed[i].table.querySelectorAll('table.el-table__body tbody tr');
        for (var r = 0; r < rows.length; r++) rows[r].style.display = '';
      }
    },

    /** 「オリジナルに戻す」を解除し、保存済みの並べ替え・絞り込みへ戻す */
    peekRestore: function () {
      for (var i = 0; i < lastProcessed.length; i++) {
        applyFilterAndSort(lastProcessed[i].table, lastProcessed[i].state, lastProcessed[i].ths);
      }
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);


/**
 * DBSEXT 「オリジナルに戻す」トグル
 *
 * なんらかの事情で拡張を適用していない素のポータル画面を見たい利用者のために、
 * 拡張の見た目・追加UIを**一時的に**丸ごと隠すボタンを用意する。
 *
 * ---------------------------------------------------------------------------
 * 設計方針
 * ---------------------------------------------------------------------------
 * ポータルのDOMは一切削除・移動しない（契約§6）。やることは2つだけ:
 *
 *   1. 拡張が挿入した <style> を無効化する（sticky・配色・サイドバー幅などが消える）
 *   2. 拡張が作った要素（own-root / own-leaf、`core.js` の ATTR_KIND から機械的に
 *      導く）を一括で非表示にする
 *
 * さらに、拡張が**隠していたポータル本来の表示**（車両詳細の標準表、たたんだ操作列、
 * 絞り込みで隠れた行）は、隠す側のモジュール自身に「覗く／戻す」を持たせてある
 * （`vehicleProblems.peekShowAll/peekRestore` 等）。ここから呼ぶだけで、
 * **保存済みの利用者設定（列のたたみ状態など）には一切触れない**。
 *
 * 状態は保存しない。**ページを開き直せば必ず拡張適用に戻る。**
 * 「オフにしたことを忘れて、拡張が壊れたと思われる」事故を避けるため。
 */
(function (global) {
  'use strict';
  var D = global.DBSEXT;

  var HOST_ATTR = 'data-dbsext-original-view';
  var BTN_ATTR = 'data-dbsext-original-view-btn';
  var STYLE_IDS = ['dbsext-skin', 'dbsext-table-wrap-style', 'dbsext-table-columns-width'];

  var active = false;

  function setStylesEnabled(enabled) {
    if (typeof document === 'undefined') return;
    for (var i = 0; i < STYLE_IDS.length; i++) {
      var el = document.getElementById(STYLE_IDS[i]);
      if (el) el.disabled = !enabled;
    }
  }

  /** 自前UI（root+leaf）を一括で隠す／戻す。トグルボタン自身は対象から外す */
  function setOwnUiHidden(hidden) {
    if (typeof document === 'undefined' || !D.core || !D.core.OWN_UI_SELECTOR_ALL) return;
    var nodes = document.querySelectorAll(D.core.OWN_UI_SELECTOR_ALL);
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      // トグルボタン自身（とその中身）は常に見えている必要がある
      if (typeof node.closest === 'function' && node.closest('[' + HOST_ATTR + ']')) continue;
      node.style.display = hidden ? 'none' : '';
    }
  }

  /** 拡張が隠している「本来ポータルに見えるはずのもの」を覗く／戻す */
  function peekEachModule(show) {
    var method = show ? 'peekShowAll' : 'peekRestore';
    var targets = [D.vehicleProblems, D.tableColumns, D.tableTools, D.portBulkActions, D.beacons];
    for (var i = 0; i < targets.length; i++) {
      var mod = targets[i];
      if (mod && typeof mod[method] === 'function') {
        try { mod[method](); } catch (e) {
          D.core.log('original-view: ' + method + ' 失敗: ' + (e && e.message ? e.message : e), true);
        }
      }
    }
  }

  function updateButtonLabel(btn) {
    btn.textContent = active ? '拡張表示に戻す' : 'オリジナル表示';
    btn.title = active
      ? 'クリックすると拡張の見た目・追加機能に戻ります'
      : 'クリックすると拡張の変更前（素のポータル）を一時的に見られます';
  }

  function toggle(btn) {
    active = !active;
    setStylesEnabled(!active);
    setOwnUiHidden(active);
    peekEachModule(active);

    if (!active) {
      // オフに戻した直後は、次のDOM変化を待たずに拡張側の表示を即座に復元する
      // （並べ替え・絞り込みの再適用、固定ボタン類の再配置など）
      if (D.core && typeof D.core.reapplyAll === 'function') {
        D.core.reapplyAll();
      }
    }

    updateButtonLabel(btn);
  }

  function ensureButton() {
    if (typeof document === 'undefined' || !document.body) return;
    if (document.querySelector('[' + HOST_ATTR + ']')) return;

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute(HOST_ATTR, '1');
    btn.setAttribute(BTN_ATTR, '1');
    btn.style.cssText = [
      'position: fixed',
      'right: 12px',
      'bottom: 12px',
      'z-index: 2147483000',
      'background: rgba(0, 0, 0, 0.75)',
      'color: #ffffff',
      'border: none',
      'border-radius: 20px',
      'padding: 8px 16px',
      'font-size: 12px',
      'font-weight: bold',
      'cursor: pointer',
      'box-shadow: 0 2px 8px rgba(0,0,0,0.25)'
    ].join(';');

    updateButtonLabel(btn);
    btn.addEventListener('click', function () { toggle(btn); });
    document.body.appendChild(btn);
  }

  D.originalView = {
    apply: function () {
      ensureButton();
    },

    /**
     * 現在「オリジナル表示」中かどうか。他モジュールが自分の定期再適用処理
     * （`core.js`の`reapplyAll()`から`apply()`のたびに走る処理）を、オリジナル
     * 表示中はスキップするために使う（例: `port-bulk-actions.js`が`apply()`のたびに
     * ポータル純正表を無条件で再び隠し、`peekShowAll()`で戻したはずの表示を
     * 次の再適用で壊してしまう回帰への対応。2026-08-12独立監査指摘）。
     */
    isActive: function () { return active; },

    // テスト・診断用
    _isActive: function () { return active; },
    _reset: function () { active = false; }
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
