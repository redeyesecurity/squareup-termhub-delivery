import { notFound } from 'next/navigation';
import { noteShareView, resolveShare, shareMessages } from '@/lib/share';
import { shareMode } from '@/lib/share-window';
import { PublicRoom } from '@/components/PublicRoom';
import { ThemeToggle } from '@/components/ThemeToggle';

export const dynamic = 'force-dynamic';

// A shared room is not something to index, and the title should not leak the
// room name into a browser history somebody screenshots.
export const metadata = {
  title: 'Shared room',
  robots: { index: false, follow: false, nocache: true },
};

export default async function SharedRoomPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const share = await resolveShare(token);
  if (!share) notFound();

  const messages = await shareMessages(share, 0);
  const mode = shareMode(share);
  // Opening the link is the view. It used to be counted in the polling route
  // instead, on a request with no cursor, which meant a link on a quiet room
  // counted one view every five seconds while a link on a busy one counted
  // none: the first poll of a room with messages already carries a cursor.
  await noteShareView(share.id);
  // What this particular link is, said in a sentence rather than left for the
  // reader to work out from what happens to be on screen (SQ-122). Both ends of
  // the window are in it, because "read-only" alone does not say whether what
  // you are looking at will still be the same tomorrow.
  const windowNote = mode === 'frozen'
    ? 'This link shows one room as it stood when it was shared, and nothing else in SquareUP. Anything said afterwards stays out of it.'
    : Number(share.min_seq) === 0
      ? 'This link shows one room, the conversation behind it included, and keeps up with it as it moves. Nothing else in SquareUP is visible through it.'
      : 'This link shows one room from the moment it was shared onward, and nothing else in SquareUP.';

  return (
    <div className="mx-auto w-full max-w-[900px] px-4 py-6 sm:px-6">
      <header className="mb-4 flex flex-wrap items-center gap-3">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/mark-128.png" alt="" width={30} height={30} className="rounded-lg" />
        <div className="min-w-0 flex-1">
          <p className="display text-[17px] leading-tight tracking-tight">
            Square<span className="accent">UP</span>{' '}
            <span className="text-dim">#{share.room_key}</span>
          </p>
          <p className="text-[11.5px] text-faint">
            {share.label ? `${share.label} · ` : ''}
            {mode === 'frozen'
              ? 'Read-only historical view. It stops where it was shared.'
              : 'Read-only live view. It keeps updating, and nobody here can post.'}
          </p>
        </div>
        <ThemeToggle />
      </header>

      <PublicRoom
        token={token}
        roomKey={share.room_key}
        topic={share.room_topic}
        initial={messages as never[]}
        mode={mode}
      />

      <p className="mt-4 text-center text-[11px] leading-relaxed text-faint">
        {windowNote}
        {share.expires_at ? ` It stops working on ${new Date(share.expires_at).toLocaleDateString()}.` : ''}
      </p>
    </div>
  );
}
