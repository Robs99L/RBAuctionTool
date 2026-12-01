import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/online-count", () => ({ OnlineCount: () => null }));
vi.mock("@/components/rb-logo", () => ({ RbLogo: () => null }));

import { AdminViewHeader } from "./admin-view-header";

describe("admin presentation navigation", () => {
  it("does not expose presentation navigation before admin sign-in", () => {
    const html = renderToStaticMarkup(createElement(AdminViewHeader));
    expect(html).toContain('href="/"');
    expect(html).not.toContain('href="/presentation"');
  });

  it.each([false, true])("opens presentation in another tab for an authenticated admin, including demo=%s", demo => {
    const html = renderToStaticMarkup(createElement(AdminViewHeader, { authenticated: true, demo }));
    expect(html).toContain('href="/presentation"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Presentation view");
  });
});
