import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { FocusableButton } from "../components/layout/FocusableButton";
import { getProviderLinkForTitle, getTitleById } from "../lib/account/mediaRegistry";
import { buildPostContentUrl } from "../lib/searchCache";

export function SyncedContent({link}: {link: string}) {
  const id = link.slice("vega-sync://".length);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const saved = getProviderLinkForTitle(id);
  if (saved) return <Navigate replace to={buildPostContentUrl({
    link: saved.link, providerValue: saved.provider, image: saved.poster || undefined,
  })} />;
  return <main className="content-detail-state">
    <h1>{getTitleById(id)?.title || params.get("title") || "Synced title"}</h1>
    <p>This entry has no provider link. Sync again from the updated app where you watched it.</p>
    <FocusableButton className="content-primary-button" onClick={() => navigate(-1)}>Go back</FocusableButton>
  </main>;
}
