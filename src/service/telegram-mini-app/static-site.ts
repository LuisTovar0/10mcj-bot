import { file } from "bun";

const publicRoot = "./dist/mini-app/browser";
const publicSegment = /^[\w-]+(?:\.[\w-]+)*$/;
const assetExtension = /\.(?:css|gif|ico|jpe?g|js|png|svg|webp|woff2?)$/i;
const hashedBundle = /-[A-Z0-9]{8}\.(?:js|css)$/;
const notFound = () => new Response("Not found", { status: 404 });

export async function serveMiniApp(path: string): Promise<Response> {
  const relativePath = path.slice("/mini-app/".length);
  const segments = relativePath ? relativePath.split("/") : [];
  if (!segments.every(segment => publicSegment.test(segment)) || segments[0] === "src" || segments[0] === "vendor")
    return notFound();

  const isPage = relativePath === "index.html" || segments.every(segment => !segment.includes("."));
  if (!isPage && !assetExtension.test(relativePath)) return notFound();

  const asset = file(`${ publicRoot }/${ isPage ? "index.html" : relativePath }`);
  if (!(await asset.exists())) {
    return isPage
      ? new Response("Mini App unavailable", { status: 503 })
      : notFound();
  }

  return new Response(asset, {
    headers: {
      "Cache-Control": hashedBundle.test(relativePath) ? "public, max-age=31536000, immutable" : "no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
