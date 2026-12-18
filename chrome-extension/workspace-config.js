(() => {
  'use strict';

  const WORKSPACE_PREFERENCES_KEY = 'keyleaf_meeting_workspace_v1';
  const DEFAULT_WORKSPACE_ADDRESS = 'http://127.0.0.1:5173';
  const WORKSPACE_TRUST_KEY = 'keyleaf_trusted_workspace_address_v2';
  const LEGACY_WORKSPACE_TRUST_KEY = 'keyleaf_trusted_workspace_origin_v1';
  const MAX_WORKSPACE_ADDRESS_LENGTH = 2048;

  function readWorkspaceTarget(input) {
    try {
      if (typeof input !== 'string' || input.length > MAX_WORKSPACE_ADDRESS_LENGTH) return null;
      const url = new URL(input);
      const local = ['127.0.0.1', 'localhost'].includes(url.hostname);
      if (url.username || url.password || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.pathname.endsWith('.git')) return null;
      url.hash = '';
      const address = url.href;
      if (address.length > MAX_WORKSPACE_ADDRESS_LENGTH) return null;
      url.searchParams.set('live', '1');
      url.searchParams.set('meet', '1');
      const probeLocally = local && url.protocol === 'http:' && url.port === '5173';
      return { address, url: url.href, origin: url.origin, probeLocally };
    } catch {
      return null;
    }
  }

  function isTrustedWorkspace(target, approvedAddress) {
    return Boolean(target && (target.address === DEFAULT_WORKSPACE_ADDRESS + '/' || target.address === approvedAddress));
  }

  function readWorkspacePreferences(value) {
    const target = readWorkspaceTarget(value?.url) ?? readWorkspaceTarget(DEFAULT_WORKSPACE_ADDRESS);
    return { url: target.address, captionsOnly: value?.captionsOnly === true };
  }

  globalThis.__KeyleafWorkspaceConfig = {
    WORKSPACE_PREFERENCES_KEY, DEFAULT_WORKSPACE_ADDRESS, WORKSPACE_TRUST_KEY, LEGACY_WORKSPACE_TRUST_KEY,
    readWorkspaceTarget, isTrustedWorkspace, readWorkspacePreferences,
  };
})();
