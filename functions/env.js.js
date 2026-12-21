export const onRequestGet = ({ env }) => {
  const cfg = {
    SUPABASE_URL: env.SUPABASE_URL,
    SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY,
    SUPABASE_SCHEMA: env.SUPABASE_SCHEMA,
  };
  return new Response(`window.__ENV = ${JSON.stringify(cfg)};`, {
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "no-store",
    },
  });
};
