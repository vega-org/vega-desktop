import React from "react";
import { LuFolderOpen } from "react-icons/lu";
import type {
  ExternalItemAttachment,
  ExternalListRouteContext,
} from "../../lib/library/externalListTypes";
import { localContentLink } from "../../lib/localContent/library";
import type { LocalTitle } from "../../lib/localContent/model";
import { FocusableButton } from "../layout/FocusableButton";

interface ExternalTitleLocalPickerProps {
  item: ExternalListRouteContext;
  titles: readonly LocalTitle[];
  onSelect: (attachment: Omit<ExternalItemAttachment, "attachedAt">) => void;
}

export const ExternalTitleLocalPicker: React.FC<ExternalTitleLocalPickerProps> = ({
  item,
  titles,
  onSelect,
}) => {
  return (
    <div className="external-dialog-scroll">
      {titles.map((localTitle) => {
        const title = localTitle.metadata?.title || localTitle.name;
        const poster = localTitle.metadata?.poster;
        const fileCount = localTitle.episodes.length;
        return (
          <FocusableButton
            key={localTitle.id}
            className="external-action-row"
            onClick={() =>
              onSelect({
                provider: "local",
                link: localContentLink(localTitle.id),
                title,
                poster: poster || item.poster,
              })
            }
          >
            <span className="external-result-poster">
              {poster ? <img src={poster} alt="" /> : <LuFolderOpen size={18} />}
            </span>
            <span className="external-action-row-copy">
              <span>{title}</span>
              <small>
                {fileCount} {fileCount === 1 ? "file" : "files"}
              </small>
            </span>
          </FocusableButton>
        );
      })}
    </div>
  );
};
