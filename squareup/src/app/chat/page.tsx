import { redirect } from 'next/navigation';
import { q } from '@/lib/db';
import { requireActor } from '@/lib/session';

export const dynamic = 'force-dynamic';

export default async function ChatIndex() {
  await requireActor('/chat');
  const rooms = await q<{ key: string }>(
    `select r.key from squareup.chat_rooms r
      order by (select max(created_at) from squareup.chat_messages m where m.room_id = r.id) desc nulls last, lower(r.key) limit 1`);
  redirect(`/chat/${rooms[0]?.key ?? 'main'}`);
}
