// 2026 headshots are served from the site's own Supabase storage. Allow that one
// public bucket and nothing else on the host.
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ? new URL(process.env.NEXT_PUBLIC_SUPABASE_URL) : null;
const headshotPattern = supabaseUrl && {
  protocol: supabaseUrl.protocol.replace(':', ''),
  hostname: supabaseUrl.hostname,
  port: supabaseUrl.port,
  pathname: '/storage/v1/object/public/cincy-voices-public-headshots/**',
};

/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'image.mux.com' },
      ...(headshotPattern ? [headshotPattern] : []),
    ],
  },
};

export default nextConfig;
