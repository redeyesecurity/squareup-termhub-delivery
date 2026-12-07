import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 text-center">
      <p className="display text-5xl accent">404</p>
      <p className="text-[15px] text-dim">That ticket, project or page does not exist.</p>
      <Link href="/" className="btn btn-glass mt-2">Back to the dashboard</Link>
    </div>
  );
}
