import { ButtonLink, EmptyState } from "../../components/ui";

export default function NotFound() {
  return <EmptyState title="Not found" action={<ButtonLink href="/content" variant="primary">Back to Content Library</ButtonLink>}>This page or publication doesn&apos;t exist, or it was removed from the platform.</EmptyState>;
}
