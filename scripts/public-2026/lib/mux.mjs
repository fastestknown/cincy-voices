// The video host: the few calls the publishing tools make, and nothing else.
//
//   getAsset(assetId)                     the asset's status and its video IDs
//   createPublicPlaybackId(assetId)       a new public video ID on the asset
//   deletePlaybackId(assetId, playbackId) removes one video ID; one that is already gone is fine
//
// A public video ID is how the public site plays a clip. It is made at staging, deleted when a
// staged item is withdrawn or a live one taken down, and nothing else here changes the asset.
// The private (signed) ID the portal uses is never touched.
//
// Keys come from the portal's own settings (MUX_TOKEN_ID and MUX_TOKEN_SECRET), read by the
// command line from a local env file. No message here repeats a key or a response body. The
// network is passed in as `fetchImpl`, so a test can use a fake host.
export const MUX_API_ORIGIN = 'https://api.mux.com';

const ID = /^[A-Za-z0-9]{1,128}$/;
// Letters, digits and punctuation with no space or control character, as a header value must be.
const HEADER_VALUE = /^[\x21-\x7e]+$/;
const BODY_MAX_CHARS = 2_000_000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function refuse(why) {
  const error = new Error(`video host: ${why}`);
  error.code = 'CV_MUX';
  return error;
}

export const isMuxId = (value) => typeof value === 'string' && ID.test(value);

function requireId(value, what) {
  if (!isMuxId(value)) throw refuse(`${what} is not a video host id`);
  return value;
}

async function readJson(response, what) {
  let text;
  try {
    text = await response.text();
  } catch {
    throw refuse(`${what}: the answer could not be read`);
  }
  if (text.length > BODY_MAX_CHARS) throw refuse(`${what}: the answer is too long`);
  try {
    return JSON.parse(text);
  } catch {
    throw refuse(`${what}: the answer is not JSON`);
  }
}

// The fields the tools use from an asset record.
function readAsset(body, assetId) {
  const data = isObject(body) ? body.data : null;
  if (!isObject(data) || data.id !== assetId) throw refuse('the asset record is not the one asked for');
  const playbackIds = Array.isArray(data.playback_ids) ? data.playback_ids : [];
  return {
    id: data.id,
    status: typeof data.status === 'string' ? data.status : null,
    playback_ids: playbackIds
      .filter((entry) => isObject(entry) && isMuxId(entry.id))
      .map((entry) => ({ id: entry.id, policy: typeof entry.policy === 'string' ? entry.policy : null })),
    // Downloadable copies, when the asset has them switched on. Shown, never blocking.
    downloadable: (typeof data.mp4_support === 'string' && data.mp4_support !== 'none')
      || (isObject(data.static_renditions) && Array.isArray(data.static_renditions.files) && data.static_renditions.files.length > 0),
  };
}

export function muxClient({ tokenId, tokenSecret, fetchImpl } = {}) {
  if (typeof fetchImpl !== 'function') throw refuse('fetchImpl must be a function');
  if (typeof tokenId !== 'string' || !HEADER_VALUE.test(tokenId) || typeof tokenSecret !== 'string' || !HEADER_VALUE.test(tokenSecret)) {
    throw refuse('the access token id and secret must be text with no spaces');
  }
  const authorization = `Basic ${Buffer.from(`${tokenId}:${tokenSecret}`, 'utf8').toString('base64')}`;

  async function call(method, path, what, body) {
    let response;
    try {
      response = await fetchImpl(`${MUX_API_ORIGIN}${path}`, {
        method,
        headers: { Authorization: authorization, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        cache: 'no-store',
      });
    } catch {
      throw refuse(`${what}: the request could not be completed`);
    }
    if (!isObject(response) || !Number.isInteger(response.status)) throw refuse(`${what}: no answer`);
    return response;
  }

  return {
    async getAsset(assetId) {
      const id = requireId(assetId, 'the asset id');
      const response = await call('GET', `/video/v1/assets/${encodeURIComponent(id)}`, 'reading an asset');
      if (response.status === 404) return null;
      if (response.status !== 200) throw refuse(`reading an asset failed with status ${response.status}`);
      return readAsset(await readJson(response, 'reading an asset'), id);
    },

    async createPublicPlaybackId(assetId) {
      const id = requireId(assetId, 'the asset id');
      const response = await call('POST', `/video/v1/assets/${encodeURIComponent(id)}/playback-ids`, 'adding a public video id', { policy: 'public' });
      if (response.status !== 201 && response.status !== 200) throw refuse(`adding a public video id failed with status ${response.status}`);
      const body = await readJson(response, 'adding a public video id');
      const data = isObject(body) ? body.data : null;
      if (!isObject(data) || !isMuxId(data.id) || data.policy !== 'public') throw refuse('the new video id is not a public one');
      return data.id;
    },

    // True when it was deleted now, false when it was already gone.
    async deletePlaybackId(assetId, playbackId) {
      const asset = requireId(assetId, 'the asset id');
      const playback = requireId(playbackId, 'the video id');
      const response = await call('DELETE', `/video/v1/assets/${encodeURIComponent(asset)}/playback-ids/${encodeURIComponent(playback)}`, 'removing a video id');
      if (response.status === 204 || response.status === 200) return true;
      if (response.status === 404) return false;
      throw refuse(`removing a video id failed with status ${response.status}`);
    },
  };
}

// What the tools need to be true of an asset before they add a public video ID to it: it is ready,
// it is the asset the snapshot names, and it still has the private ID the portal plays it with.
// Returns the problems, empty when there are none. `known` lists the public video IDs that a
// staged or live row already accounts for; any other public ID on the asset is a leftover that the
// audit or an undo must deal with first.
export function assetProblems(asset, { assetId, signedPlaybackId, known = [] }) {
  if (asset === null) return ['the video host has no such asset'];
  const problems = [];
  if (asset.id !== assetId) problems.push('the video host answered with a different asset');
  if (asset.status !== 'ready') problems.push(`the asset is not ready (${asset.status ?? 'no status'})`);
  if (!asset.playback_ids.some((entry) => entry.id === signedPlaybackId && entry.policy === 'signed')) {
    problems.push('the asset no longer has the private video id the snapshot names');
  }
  const leftovers = asset.playback_ids.filter((entry) => entry.policy === 'public' && !known.includes(entry.id));
  if (leftovers.length > 0) problems.push(`the asset already has ${leftovers.length} public video id${leftovers.length === 1 ? '' : 's'} that no staged or live row accounts for`);
  return problems;
}
