/**
 * 利用者向けポートマップ (public_map.js)
 * IFRAME 埋め込み対応 & URLパラメータ(?area=...) 必須安全仕様
 */

(function () {
    'use strict';

    // UI要素
    const mapElement = document.getElementById('map');
    const noParamsScreen = document.getElementById('no-params-screen');
    const searchInput = document.getElementById('public-search-input');
    const searchClearBtn = document.getElementById('public-search-clear');
    const langToggleBtn = document.getElementById('lang-toggle-btn');
    const areaBadge = document.getElementById('area-badge');
    const updateTimeDisplay = document.getElementById('update-time-display');
    const headerUpdateBadge = document.getElementById('header-update-badge');
    const headerUpdateTime = document.getElementById('header-update-time');
    const appTitleText = document.getElementById('app-title-text');

    // 状態管理
    let map = null;
    let markersGroup = null;
    let allPorts = [];
    let filteredPorts = [];
    let currentLang = 'ja'; // 'ja' or 'en'
    let currentAreaParam = '';
    let latestUpdatedAt = '';
    let isInitialLoad = true;
    let autoRefreshTimer = null;

    /**
     * 更新時刻文字列からスマートな時刻表示（HH:MM 更新）を生成
     */
    function formatUpdateTime(rawStr, lang = 'ja') {
        if (!rawStr) return '--:--';
        // "2026-10-15 19:00:09" または "2026/10/15 19:00:09" から HH:MM を抽出
        const timePart = rawStr.includes(' ') ? rawStr.split(' ')[1] : rawStr;
        const timeParts = timePart.split(':');
        const hhmm = timeParts.length >= 2 ? `${timeParts[0]}:${timeParts[1]}` : timePart;
        
        if (lang === 'en') {
            return `Updated ${hhmm}`;
        }
        return `${hhmm} 更新`;
    }

    /**
     * 更新日時UIの反映
     */
    function updateTimestampUI(timestampStr) {
        if (!timestampStr) return;
        const formatted = formatUpdateTime(timestampStr, currentLang);
        
        if (headerUpdateTime) {
            headerUpdateTime.innerText = formatted;
        }
        if (headerUpdateBadge) {
            headerUpdateBadge.setAttribute('title', `約5分間隔で自動更新 (最終更新: ${timestampStr})`);
        }
        if (updateTimeDisplay) {
            updateTimeDisplay.innerText = `${I18N[currentLang].updatedAt}: ${timestampStr}`;
        }
    }

    const AREA_CODE_ALIASES = Object.freeze({
        FKI: '福井',
        KMT: '小松',
        KNZ: '金沢',
        SNN: '上田千曲広域',
        TRG: '敦賀'
    });

    function normalizePublicAreaName(value) {
        const name = String(value || '').trim();
        if (!name) return '';
        const areaCode = name.split('_', 1)[0].toUpperCase();
        return AREA_CODE_ALIASES[areaCode] || name;
    }

    // 言語ごとのテキスト定義
    const I18N = {
        ja: {
            title: 'ポート利用状況',
            searchPlaceholder: 'ポート名を検索...',
            bikesAvailable: '利用可能',
            capacity: 'ラック数',
            updatedAt: '更新日時',
            noPortsFound: '該当するポートが見つかりません',
            units: '台'
        },
        en: {
            title: 'Bike Share Availability',
            searchPlaceholder: 'Search port...',
            bikesAvailable: 'Available',
            capacity: 'Docks',
            updatedAt: 'Updated',
            noPortsFound: 'No ports found',
            units: 'bikes'
        }
    };

    /**
     * 野々市フォーカスモードかどうかの判定
     */
    function isNonoichiMode() {
        const params = new URLSearchParams(window.location.search);
        const center = (params.get('center') || '').toLowerCase();
        const focus = (params.get('focus') || '').toLowerCase();
        const area = (params.get('area') || '').toLowerCase();
        return center === 'nonoichi' || center === '野々市' ||
               focus === 'nonoichi' || focus === '野々市' ||
               area === 'nonoichi' || area === '野々市';
    }

    /**
     * ポートが野々市エリアに関連するかどうかの判定
     */
    function isNonoichiPort(port) {
        if (!port) return false;
        const nameJa = String(port.port_name || '');
        const nameEn = String(port.port_name_en || '').toLowerCase();
        return nameJa.includes('野々市') || nameEn.includes('nonoichi') || nameJa.startsWith('N-');
    }

    /**
     * エリア制約を取得
     * HTMLタグ (body または #public-app-container) の data-area 属性で固定されている場合は
     * それを最優先（固定エリアモード）とし、未指定の場合は従来通り URL パラメータ (?area=...) から取得する。
     */
    function getAreaParam() {
        const appContainer = document.getElementById('public-app-container');
        const lockedArea = (document.body && document.body.getAttribute('data-area')) ||
                           (appContainer && appContainer.getAttribute('data-area'));
        if (lockedArea) {
            return lockedArea.trim();
        }
        const params = new URLSearchParams(window.location.search);
        const area = (params.get('area') || '').trim();
        // 野々市は金沢エリアデータ内に包括されているため、データ取得先としては金沢を割り当てる
        if (area.toLowerCase() === 'nonoichi' || area === '野々市') {
            return '金沢';
        }
        return area;
    }

    /**
     * パラメータ未指定時の安全画面（データ非表示）の展開
     */
    function showNoParamsNotice() {
        if (noParamsScreen) {
            noParamsScreen.style.display = 'flex';
        }
        const appContainer = document.getElementById('public-app-container');
        if (appContainer) {
            appContainer.style.display = 'none';
        }
    }

    let currentBaseKey = 'googleRoad';
    let currentBaseLayer = null;

    /**
     * 指定された種類と言語設定のタイルレイヤーを取得
     */
    function getBaseTileLayer(key, lang = 'ja') {
        const langParam = lang === 'en' ? '&hl=en' : '&hl=ja';
        switch (key) {
            case 'googleSatellite':
                return L.tileLayer(`https://mt1.google.com/vt/lyrs=y${langParam}&x={x}&y={y}&z={z}`, {
                    maxZoom: 21,
                    attribution: '&copy; <a href="https://maps.google.com/" target="_blank">Google Maps</a>'
                });
            case 'gsiStd':
                return L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png', {
                    maxZoom: 18,
                    attribution: '&copy; <a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank">国土地理院</a>'
                });
            case 'gsiPale':
                return L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png', {
                    maxZoom: 18,
                    attribution: '&copy; <a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank">国土地理院</a>'
                });
            case 'googleRoad':
            default:
                return L.tileLayer(`https://mt1.google.com/vt/lyrs=m${langParam}&x={x}&y={y}&z={z}`, {
                    maxZoom: 21,
                    attribution: '&copy; <a href="https://maps.google.com/" target="_blank">Google Maps</a>'
                });
        }
    }

    /**
     * ベースマップレイヤーの変更・切り替え
     */
    function setBaseMap(key) {
        currentBaseKey = key;
        if (currentBaseLayer && map) {
            map.removeLayer(currentBaseLayer);
        }
        currentBaseLayer = getBaseTileLayer(currentBaseKey, currentLang);
        if (map) {
            currentBaseLayer.addTo(map);
        }
    }

    /**
     * 地図の初期化
     */
    function initMap() {
        map = L.map('map', {
            zoomControl: false,
            attributionControl: true
        }).setView([36.56, 136.65], 13); // 初期仮位置（金沢近辺）

        // Zoom コントロールを右下に配置
        L.control.zoom({ position: 'bottomright' }).addTo(map);

        // デフォルト: Google マップ (googleRoad) を追加
        setBaseMap('googleRoad');

        markersGroup = L.layerGroup().addTo(map);
        window._publicMap = map;

        // ベースマップ切替イベントの登録
        const basemapSelect = document.getElementById('public-basemap-select');
        if (basemapSelect) {
            basemapSelect.value = 'googleRoad';
            basemapSelect.addEventListener('change', (e) => {
                setBaseMap(e.target.value);
            });
        }
    }



    const R2_PUBLIC_PORTS_URL = 'https://dbs-rebalance-support.pages.dev/api/public-ports';

    /**
     * ポートデータのロード（Cloudflare R2 からのデータフェッチ & ローカルフォールバック）
     */
    async function loadPublicData() {
        let data = null;
        const timestamp = new Date().getTime();

        // 1. 作業員用マップと同等の Cloudflare R2 からのフェッチ (キャッシュ強制バイパス)
        try {
            const response = await fetch(`${R2_PUBLIC_PORTS_URL}?t=${timestamp}`, {
                cache: 'no-store'
            });
            if (response.ok) {
                data = await response.json();
                console.log('Success: Cloudflare R2 から最新ポートデータを取得しました。');
            }
        } catch (e) {
            console.warn('Warning: Cloudflare R2 からのフェッチに失敗しました。ローカル相対パスを試行します...', e);
        }

        // 2. ローカル相対パスからのフェッチフォールバック（開発・ローカルテスト環境用）
        if (!data) {
            try {
                const response = await fetch(`public_ports.json?t=${timestamp}`, {
                    cache: 'no-store'
                });
                if (response.ok) {
                    data = await response.json();
                }
            } catch (e) {
                console.warn('Warning: ローカル JSON のフェッチにも失敗しました。', e);
            }
        }

        // 3. 静的 window.PUBLIC_PORTS_DATA のフォールバック
        if (!data && window.PUBLIC_PORTS_DATA) {
            data = window.PUBLIC_PORTS_DATA;
        }

        if (!data || !data.ports) {
            console.error('Failed to load public ports data.');
            return;
        }

        // 最新のデータ作成日時の保持 & UI反映
        if (data.updated_at) {
            const isDataChanged = latestUpdatedAt && latestUpdatedAt !== data.updated_at;
            latestUpdatedAt = data.updated_at;
            updateTimestampUI(latestUpdatedAt);

            // データが新しく更新された場合、ヘッダーバッジを一瞬発光させて視覚的に通知
            if (isDataChanged && headerUpdateBadge) {
                headerUpdateBadge.classList.remove('just-updated');
                void headerUpdateBadge.offsetWidth; // リフローを強制
                headerUpdateBadge.classList.add('just-updated');
                console.log(`✨ 新しいポートデータを受信・反映しました (更新日時: ${latestUpdatedAt})`);
            }
        }

        allPorts = data.ports;
        filterAndRender();
    }


    /**
     * エリア制限および検索ワードによるポートのフィルタリング & マップ描画
     */
    function filterAndRender() {
        if (!allPorts.length) return;

        // 1. エリアパラメータによる必須絞り込み
        const targetArea = normalizePublicAreaName(currentAreaParam).toLowerCase();
        let areaPorts = allPorts.filter(p => {
            const aName = normalizePublicAreaName(p.area_name).toLowerCase();
            return aName === targetArea;
        });

        // 提供外（停止中・一時休止中または利用者非公開）および仮想ポート（ポート外）の確実な除外
        areaPorts = areaPorts.filter(p => {
            if (p.service_state === '停止中' || p.service_state === '一時休止中' || p.publish_flag === false) return false;
            const pName = String(p.port_name || '');
            if (pName.includes('ポート外')) return false;
            return true;
        });

        // エリア名バッジの更新
        if (areaBadge) {
            if (isNonoichiMode()) {
                areaBadge.innerText = currentLang === 'en' ? 'Nonoichi' : '野々市';
            } else {
                const matchedAreaName = areaPorts.length > 0
                    ? normalizePublicAreaName(areaPorts[0].area_name)
                    : normalizePublicAreaName(currentAreaParam);
                if (currentLang === 'en') {
                    areaBadge.innerText = (matchedAreaName === '金沢' || matchedAreaName === 'KNZ') ? 'Kanazawa' : matchedAreaName;
                } else {
                    areaBadge.innerText = matchedAreaName;
                }
            }
        }

        // 2. 検索キーワードによる追加絞り込み
        const keyword = (searchInput ? searchInput.value : '').trim().toLowerCase();
        if (keyword) {
            filteredPorts = areaPorts.filter(p => {
                const pNameJa = (p.port_name || '').toLowerCase();
                const pNameEn = (p.port_name_en || '').toLowerCase();
                return pNameJa.includes(keyword) || pNameEn.includes(keyword);
            });
        } else {
            filteredPorts = areaPorts;
        }

        // 3. マーカーのプロット
        renderMarkers();
    }

    /**
     * マーカーの描画 & fitBounds によるズーム自動調整
     */
    function renderMarkers() {
        if (!markersGroup) return;
        
        // 開いているポップアップのポート名またはIDを退避
        let openPopupPortName = null;
        map.eachLayer(layer => {
            if (layer instanceof L.Marker && layer.isPopupOpen()) {
                const popupContent = layer.getPopup() ? layer.getPopup().getContent() : '';
                // ポップアップ内のタイトル要素を簡易抽出
                const match = popupContent.match(/class="popup-port-title">([^<]+)</);
                if (match) {
                    openPopupPortName = match[1];
                }
            }
        });

        markersGroup.clearLayers();
        if (!filteredPorts.length) return;

        const bounds = L.latLngBounds();

        filteredPorts.forEach(port => {
            const lat = port.lat;
            const lon = port.lon;
            if (!lat || !lon) return;

            bounds.extend([lat, lon]);

            const bikes = port.bikes_available || 0;
            const capacity = port.capacity || 0;

            // バッジのカラークラス
            let colorClass = 'marker-high';
            if (bikes === 0) {
                colorClass = 'marker-zero';
            } else if (bikes <= 2) {
                colorClass = 'marker-med';
            }

            // アイコン作成
            const customIcon = L.divIcon({
                className: 'custom-div-icon',
                html: `<div class="public-port-marker ${colorClass}">${bikes}</div>`,
                iconSize: [28, 28],
                iconAnchor: [14, 14],
                popupAnchor: [0, -14]
            });

            const marker = L.marker([lat, lon], { icon: customIcon });

            // ポップアップ内容の作成
            const displayName = currentLang === 'en' ? (port.port_name_en || port.port_name) : port.port_name;
            const subName = currentLang === 'en' ? port.port_name : (port.port_name_en || '');

            const pct = capacity > 0 ? Math.min(100, Math.round((bikes / capacity) * 100)) : 0;
            const zeroClass = bikes === 0 ? 'zero' : '';

            const popupContent = `
                <div class="public-popup-card">
                    <h3 class="popup-port-title">${displayName}</h3>
                    ${subName && subName !== displayName ? `<div class="popup-port-sub">${subName}</div>` : ''}
                    <div class="popup-capacity-block">
                        <div class="capacity-labels">
                            <span>${I18N[currentLang].bikesAvailable}: <strong class="capacity-count ${zeroClass}">${bikes} ${I18N[currentLang].units}</strong></span>
                            <span class="capacity-total">(${I18N[currentLang].capacity}: ${capacity})</span>
                        </div>
                        <div class="capacity-bar-track">
                            <div class="capacity-bar-fill ${zeroClass}" style="width: ${pct}%;"></div>
                        </div>
                    </div>
                </div>
            `;

            marker.bindPopup(popupContent);
            markersGroup.addLayer(marker);

            // 以前開いていたポップアップがあれば復元
            if (openPopupPortName && (displayName === openPopupPortName || port.port_name === openPopupPortName)) {
                setTimeout(() => marker.openPopup(), 50);
            }
        });

        // 初回ロード時のみエリア全体または指定中心が収まるように自動ズームフィット（定期更新時はユーザー視点を維持）
        if (isInitialLoad) {
            const params = new URLSearchParams(window.location.search);
            const centerParam = (params.get('center') || '').trim();

            if (isNonoichiMode()) {
                // 野々市モード: 野々市エリアのポート群を中心に、少し引き気味で周辺も見通せるズーム設定
                const nonoichiBounds = L.latLngBounds();
                filteredPorts.forEach(port => {
                    if (isNonoichiPort(port) && port.lat && port.lon) {
                        nonoichiBounds.extend([port.lat, port.lon]);
                    }
                });
                if (nonoichiBounds.isValid()) {
                    const center = nonoichiBounds.getCenter();
                    // Boundsから計算されるタイトな倍率より1段階ズームアウト（少し引き気味で金沢方面との接続を把握しやすく）
                    const fitZoom = map.getBoundsZoom(nonoichiBounds, false, [40, 40]);
                    const userZoom = Number(params.get('zoom'));
                    const targetZoom = !isNaN(userZoom) && userZoom > 0 ? userZoom : Math.max(11, fitZoom - 1);
                    map.setView(center, targetZoom);
                } else {
                    map.setView([36.533, 136.611], 12);
                }
            } else if (centerParam && centerParam.includes(',')) {
                // center=lat,lon 形式の任意中心指定サポート
                const [cLat, cLon] = centerParam.split(',').map(Number);
                const cZoom = Number(params.get('zoom')) || 14;
                if (!isNaN(cLat) && !isNaN(cLon)) {
                    map.setView([cLat, cLon], cZoom);
                } else if (bounds.isValid()) {
                    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
                }
            } else if (bounds.isValid()) {
                map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
            }
            isInitialLoad = false;
        }
    }

    /**
     * 言語切り替え処理
     */
    function setLanguage(lang) {
        if (!I18N[lang]) return;
        currentLang = lang;

        // ボタンのアクティブ状態
        const labels = langToggleBtn.querySelectorAll('.lang-label');
        labels.forEach(lbl => {
            if (lbl.getAttribute('data-lang') === lang) {
                lbl.classList.add('active');
            } else {
                lbl.classList.remove('active');
            }
        });

        // UIテキストの更新
        if (appTitleText) appTitleText.innerText = I18N[lang].title;
        if (searchInput) searchInput.placeholder = I18N[lang].searchPlaceholder;
        if (latestUpdatedAt) {
            updateTimestampUI(latestUpdatedAt);
        }

        // 地図タイル（Googleマップ等）の言語属性（hl=en / hl=ja）を更新
        setBaseMap(currentBaseKey);

        // エリア名バッジの言語連動更新
        if (areaBadge) {
            if (isNonoichiMode()) {
                areaBadge.innerText = lang === 'en' ? 'Nonoichi' : '野々市';
            } else {
                areaBadge.innerText = lang === 'en' ? 'Kanazawa' : '金沢';
            }
        }

        // マーカーの再描画
        renderMarkers();
    }


    /**
     * イベントリスナーの登録
     */
    function setupEvents() {
        // 画面アクティブ化（タブ復帰・スリープ解除）時の即時最新データ再取得
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                console.log('👀 画面がアクティブになったため、最新ポートデータを即座に取得します...');
                loadPublicData();
            }
        });

        // 検索窓入力イベント
        if (searchInput) {
            searchInput.addEventListener('input', () => {
                if (searchClearBtn) {
                    searchClearBtn.style.display = searchInput.value ? 'block' : 'none';
                }
                filterAndRender();
            });
        }

        // 検索クリアボタン
        if (searchClearBtn) {
            searchClearBtn.addEventListener('click', () => {
                searchInput.value = '';
                searchClearBtn.style.display = 'none';
                filterAndRender();
            });
        }

        // 言語切替ボタン
        if (langToggleBtn) {
            langToggleBtn.addEventListener('click', () => {
                const nextLang = currentLang === 'ja' ? 'en' : 'ja';
                setLanguage(nextLang);
            });
        }
    }

    /**
     * メイン初期化エントリーポイント
     */
    function init() {
        currentAreaParam = getAreaParam();

        // 【作業員用マップと同等の安全仕様】
        // URLパラメータ ?area=... が指定されていない場合はデータフェッチを行わずに安全画面を表示
        if (!currentAreaParam) {
            console.log('Safety check: No ?area parameter provided. Stopping initialization.');
            showNoParamsNotice();
            return;
        }

        // URLパラメータによる初期言語の判定 (?lang=en / ?lang=ja)
        const params = new URLSearchParams(window.location.search);
        const langParam = (params.get('lang') || '').toLowerCase();
        if (langParam === 'en') {
            currentLang = 'en';
        }

        initMap();
        setupEvents();

        // 初期言語が英語の場合はUIに反映
        if (currentLang === 'en') {
            setLanguage('en');
        }

        loadPublicData();

        // 60秒（1分）ごとのバックグラウンド自動更新ポーリング
        if (autoRefreshTimer) {
            clearInterval(autoRefreshTimer);
        }
        autoRefreshTimer = setInterval(() => {
            console.log('🔄 利用者向けポートデータの定期自動フェッチを実行中...');
            loadPublicData();
        }, 60000);
    }


    // DOMロード時に初期化実行
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
