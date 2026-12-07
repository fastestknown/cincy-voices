// The preview's key in the database (decision 37, gate G8). The site's private preview reads the
// staged items only when the secret the site holds hashes to the one row of
// cincy_voices_preview_access. This writes that row from the secret: set it, or replace it (which
// ends every link signed with an earlier secret), or remove it (which ends the preview for
// everyone). The secret never goes into the SQL, only its SHA-256, and the read-back hashes that
// again, so neither appears in what the connector returns.
//
//   previewAccessSql({ secret, setBy })   the write and its read-back
//   previewAccessSql({ off: true })       the removal and its read-back
//
// Pure: no files, network, environment or clock.
import { EMPTY_READ_BACK, doBlock, readBackOf, readBackSql, sha256Hex, sqlHex64, sqlText } from './sql.mjs';

// The database function refuses a shorter secret.
export const PREVIEW_SECRET_MIN_LENGTH = 32;
const PLAIN = /^[\x20-\x7e]+$/;

function refuse(message) {
  const error = new Error(message);
  error.code = 'CV_PREVIEW_ACCESS_REFUSED';
  return error;
}

export function previewAccessSql({ secret = null, setBy = null, off = false } = {}) {
  const readBack = readBackSql({ lineExpression: "a.secret_sha256 || '|' || a.set_by", from: 'public.cincy_voices_preview_access a' });
  if (off) {
    const block = doBlock({ body: '  DELETE FROM public.cincy_voices_preview_access;' });
    return { sql: `${block}\n${readBack}\n`, expected: EMPTY_READ_BACK };
  }
  if (typeof secret !== 'string' || secret.length < PREVIEW_SECRET_MIN_LENGTH) {
    throw refuse(`the preview setting must be at least ${PREVIEW_SECRET_MIN_LENGTH} characters`);
  }
  if (typeof setBy !== 'string' || setBy.trim() === '' || setBy !== setBy.trim() || !PLAIN.test(setBy)) {
    throw refuse('--set-by is a name in plain letters, with no space at either end');
  }
  const hash = sha256Hex(secret);
  const block = doBlock({
    body: `  INSERT INTO public.cincy_voices_preview_access AS a (id, secret_sha256, set_by, set_at)
  VALUES (true, ${sqlHex64(hash)}, ${sqlText(setBy)}, pg_catalog.now())
  ON CONFLICT (id) DO UPDATE
    SET secret_sha256 = EXCLUDED.secret_sha256, set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at;`,
  });
  return { sql: `${block}\n${readBack}\n`, expected: readBackOf([`${hash}|${setBy}`]) };
}
