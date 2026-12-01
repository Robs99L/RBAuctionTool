import { AdminPanel } from "@/components/admin-panel";

export const metadata = { title: "Administration | Christmas Auction" };

export default function AdminPage() {
  return (
    <main className="min-h-dvh bg-cream px-4 py-6 sm:px-8 sm:py-10">
      <div className="mx-auto max-w-7xl">
        <AdminPanel />
      </div>
    </main>
  );
}
