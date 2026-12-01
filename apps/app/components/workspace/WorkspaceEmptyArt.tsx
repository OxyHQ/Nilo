import { IllustrationSlot, lazyIllustration } from '@/assets/illustrations/ThemedIllustration';

const artwork = {
  writing: lazyIllustration(() => import('@/assets/illustrations/writing.svg.json')),
  search: lazyIllustration(() => import('@/assets/illustrations/search.svg.json')),
};

export function WorkspaceEmptyArt({
  name,
  size = 120,
}: {
  name: keyof typeof artwork;
  size?: number;
}) {
  return <IllustrationSlot art={artwork[name]} size={size} />;
}
