import Link from "next/link";
export default function NotFound() {
  return (
    <main className="container not-found">
      <span className="mono">404 / EENGINE</span>
      <h1>
        Page not found.
        <br />
        页面不存在。
      </h1>
      <Link className="button button-primary" href="/en">
        English home
      </Link>
      <Link className="button button-outline" href="/zh-CN">
        中文首页
      </Link>
    </main>
  );
}
