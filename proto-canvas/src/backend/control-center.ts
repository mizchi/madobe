import { desktopIcon } from './desktop-icons.ts';

const iconLabel = (name: 'personal' | 'agent' | 'apps' | 'windows' | 'activity' | 'notifications' | 'settings' | 'developer') =>
  `${desktopIcon(name)}<span data-text="${name}"></span>`;

// Keep the forms mounted while their sections collapse so drafts and settings survive navigation.
export const navigation = `
  <div class="brand"><span class="brand-icon">${desktopIcon('brand')}</span><span class="brand-name">Madobe</span></div>
  <div class="workspaces" role="group" data-label="workspace">
    <button data-ws="1" id="ws1" data-title="personal" aria-keyshortcuts="Alt+1">${iconLabel('personal')}</button>
    <button data-ws="2" id="ws2" data-title="agent" aria-keyshortcuts="Alt+2">${iconLabel('agent')}</button>
  </div>
  <nav class="global-navigation" data-label="navigation">
    <button data-center="apps" data-title="apps" aria-controls="center-apps">${iconLabel('apps')}</button>
    <button data-center="windows" data-title="windows" aria-controls="center-windows">${iconLabel('windows')}</button>
    <button data-center="activity" data-title="activity" aria-controls="center-activity">${iconLabel('activity')}<span id="attention-count" hidden></span></button>
    <button data-center="notifications" data-title="notifications" aria-controls="center-notifications">${iconLabel('notifications')}<span id="notification-count" hidden></span></button>
    <button data-center="settings" data-title="settings" aria-controls="center-settings">${iconLabel('settings')}</button>
    <button id="center-toggle" aria-controls="panel" aria-expanded="true" data-label="center" data-title="center">${desktopIcon('panel')}</button>
  </nav>
`;

const guestSettings = `
  <details class="guest-settings"><summary data-text="linuxSettings"></summary>
    <form id="guest-settings" class="section-body">
      <label><span data-text="engine"></span><select name="engine"><option value="auto" data-text="automatic"></option><option value="unkernel">unkernel / kwemu</option><option value="host">Odin / kwemu</option><option value="hybrid" data-text="hybrid"></option><option value="odin" data-text="independent"></option></select></label>
      <label><span data-text="virtualCpus"></span><select name="cpus"><option value="1">1</option><option value="2">2</option><option value="4">4</option></select></label>
      <label><span data-text="memory"></span><select name="ram"><option value="" data-text="automatic"></option><option value="96">96 MiB</option><option value="128">128 MiB</option><option value="256">256 MiB</option></select></label>
      <label><span data-text="display"></span><select name="screen"><option value="wayland" data-text="wayland"></option><option value="fb" data-text="framebuffer"></option></select></label>
      <label><span data-text="network"></span><select name="network"><option value="none" data-text="offline"></option><option value="fetch" data-text="fetch"></option><option value="wisp" data-text="wisp"></option></select></label>
      <label><span data-text="relay"></span><input name="servers" placeholder="wss://…" spellcheck="false"></label>
      <label><span data-text="disk"></span><input name="volume" pattern="[a-z0-9][a-z0-9\\-]{0,47}" maxlength="48" data-placeholder="optionalDisk" spellcheck="false"></label>
      <fieldset id="volume-tools"><legend data-text="diskTools"></legend>
        <label><span data-text="backup"></span><input type="file" name="archive" accept=".gz"></label>
        <div class="row">
          <button type="button" data-volume="export" data-text="export"></button>
          <button type="button" data-volume="import" data-text="restore"></button>
          <button type="button" data-volume="reset" data-text="reset"></button>
        </div>
      </fieldset>
      <label class="check"><input type="checkbox" name="files"><span data-text="sharedFiles"></span></label>
      <label class="check"><input type="checkbox" name="audio"><span data-text="audio"></span></label>
      <label><span data-text="keymap"></span><select name="keymap"><option value="browser" data-text="browserKeymap"></option><option value="us">US</option><option value="dvorak">Dvorak</option></select></label>
      <button class="primary" data-text="saveStartup"></button><output role="status"></output>
    </form>
  </details>
`;

export function controlCenter(hasLinux: boolean, tiled: boolean): string {
  return `
    <div class="center-header"><h1 data-text="center"></h1><button type="button" id="close-center" data-label="closeCenter">${desktopIcon('close')}</button></div>

    <details id="center-apps" class="center-section" open>
      <summary>${iconLabel('apps')}</summary>
      <div class="section-body"><div id="installed" class="app-grid"></div>
        ${hasLinux ? `<section id="wayland-controls" aria-labelledby="wayland-heading">
          <h2 id="wayland-heading" data-text="linuxSession"></h2>
          <output id="wayland-state" role="status"></output>
          <div id="wayland-checkpoint" class="muted"></div>
          <div class="row">
            <button type="button" id="save-wayland" data-text="saveWayland" hidden></button>
            <button type="button" id="resume-wayland" data-text="retryWayland" hidden></button>
            <button type="button" id="fresh-wayland" data-text="freshWayland" hidden></button>
            <button type="button" id="stop-wayland" data-text="stopWayland" hidden></button>
          </div>
          <div id="wayland-clipboard" class="row" hidden>
            <button type="button" id="copy-wayland" data-text="copyWayland"></button>
            <button type="button" id="paste-wayland" data-text="pasteWayland"></button>
          </div>
          <output id="wayland-notice" role="status"></output>
          <output id="wayland-result" role="status"></output>
          <details id="process-monitor" class="guest-settings">
            <summary data-text="processMonitor"></summary>
            <div class="row"><select data-label="linuxSession"></select><button type="button" data-refresh-processes data-text="refreshProcesses"></button></div>
            <output role="status"></output>
            <div class="process-list"><table>
              <thead><tr><th scope="col">PID</th><th scope="col" data-text="processName"></th><th scope="col">CPU</th><th scope="col" data-text="memory"></th><th scope="col" data-text="processAction"></th></tr></thead>
              <tbody></tbody>
            </table></div>
          </details>
        </section>` : ''}
      </div>
    </details>

    <details id="center-windows" class="center-section" open>
      <summary>${iconLabel('windows')}</summary>
      <div class="section-body">
        <input type="search" id="window-search" data-label="searchWindows" data-placeholder="searchWindows" aria-controls="openWins">
        <div id="openWins"></div>
        <output id="window-search-empty" class="muted" role="status" data-text="noMatchingWindows" hidden></output>
        <div class="row"><button id="arrange-windows" data-arrange="1" data-text="arrange" aria-keyshortcuts="Alt+E"></button>
        <button id="undo-arrange" data-undo-arrange="1" data-text="undoArrange" disabled></button>
        ${tiled ? '<label class="check"><input type="checkbox" id="live"><span data-text="live"></span></label>' : ''}</div>
      </div>
    </details>

    <details id="center-activity" class="center-section">
      <summary>${iconLabel('activity')}</summary>
      <div class="section-body">
        <div id="merge-result" role="status"></div><div id="merges"></div><div id="intents"></div><div id="prompts"></div>
        <h2 data-text="proposals"></h2><div id="proposals"></div>
        <h2 data-text="agentWork"></h2><div id="agent-windows" class="row"></div><div id="agent-work"></div>
      </div>
    </details>

    <details id="center-notifications" class="center-section">
      <summary>${iconLabel('notifications')}</summary>
      <div id="notices" class="section-body"></div>
    </details>

    <details id="center-settings" class="center-section">
      <summary>${iconLabel('settings')}</summary>
      <div class="section-body settings">
        <h2 data-text="appearance"></h2>
        <label><span data-text="theme"></span><select id="theme"><option value="system" data-text="system"></option><option value="light" data-text="light"></option><option value="dark" data-text="dark"></option></select></label>
        <label><span data-text="accent"></span><select id="accent"><option value="blue" data-text="blue"></option><option value="plum" data-text="plum"></option><option value="teal" data-text="teal"></option></select></label>
        <label><span data-text="language"></span><select id="locale"><option value="ja">日本語</option><option value="en">English</option></select></label>
        <label><span data-text="navigationPosition"></span><select id="navigation-position">
          <option value="top" data-text="navigationTop"></option>
          <option value="left" data-text="navigationLeft"></option>
          <option value="right" data-text="navigationRight"></option>
          <option value="bottom" data-text="navigationBottom"></option>
        </select></label>
        <button id="fullscreen" hidden></button>
        ${hasLinux ? '<label><span data-text="waylandScale"></span><select id="wayland-scale"><option value="auto" data-text="browserScale"></option><option value="1">100%</option><option value="1.25">125%</option><option value="1.5">150%</option><option value="2">200%</option></select></label>' : ''}
        ${hasLinux ? '<label class="check"><input type="checkbox" id="guest-ui-access"><span data-text="guestUiAccess"></span></label>' + guestSettings : ''}
      </div>
    </details>

    <details id="center-developer" class="center-section">
      <summary>${iconLabel('developer')}</summary>
      <div class="section-body">
        <h2 data-text="package"></h2>
        <div class="row"><input id="pkgUrl" value="packages/todo-rs/app.json" size="23" spellcheck="false" data-label="packageUrl"><button id="pkgInstall" data-text="install"></button></div>
        <div id="pkgErr" class="err" role="alert"></div>

        <h2 data-text="proposals"></h2>
        <label class="check"><input type="checkbox" id="auto"><span data-text="autoApprove"></span></label>
        <textarea class="json" id="proposalJson" spellcheck="false" data-label="proposals"></textarea>
        <div class="row"><button class="primary" id="propose" data-text="propose"></button><button id="sampleAction" data-text="actionExample"></button><button id="sampleLayout" data-text="layoutExample"></button></div>
        <div id="proposeErr" class="err"></div>

        <h2 data-text="template"></h2>
        <div class="row"><select id="sigSel" data-label="templateId"></select></div>
        <textarea class="json" id="tplJson" spellcheck="false" data-label="template"></textarea>
        <div class="row"><button id="sampleCard" data-text="cardExample"></button><button id="sampleBad" data-text="invalidExample"></button></div>
        <div class="row">
          <button class="primary" id="applyTpl" data-text="apply"></button>
          <button id="pinTpl" data-text="pin"></button>
          <button id="rejectTpl" data-text="reject"></button>
          <button id="clearTpl" data-text="remove"></button>
        </div>
        <div id="tplErr" class="err"></div><div id="cache"></div>

        <h2 data-text="diagnostics"></h2><div id="wins"></div>
        <h2 data-text="tree"></h2>
        <div class="row"><select id="treeApp" data-label="windowId"></select></div>
        <pre id="tree"></pre>
        <h2 data-text="audit"></h2><pre id="audit"></pre>
      </div>
    </details>
  `;
}
