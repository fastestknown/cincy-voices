// Where a leader's headshot lives.
// 2026 headshots sit in a public storage bucket under a random file name, recorded on
// the leader row. 2025 headshots are files in this repository, named by slug.
// Pure apart from the default address, so tests can load it directly.

export const HEADSHOT_BUCKET = 'cincy-voices-public-headshots';

type HeadshotSubject = { slug: string; headshot_path?: string | null };

export function headshotSrc(
  leader: HeadshotSubject,
  supabaseUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL
): string {
  if (leader.headshot_path && supabaseUrl) {
    const base = supabaseUrl.replace(/\/+$/, '');
    return `${base}/storage/v1/object/public/${HEADSHOT_BUCKET}/${leader.headshot_path}`;
  }
  return `/headshots/${leader.slug}.jpg`;
}
