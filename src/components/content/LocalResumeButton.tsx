import {useNavigate} from 'react-router-dom';
import type {LocalTitle} from '../../lib/localContent/model';
import {getLocalPlayerParams, getLocalResume} from '../../lib/localContent/playback';
import {readLocalProgress} from '../../lib/localContent/progress';
import useLocalContentStore from '../../lib/zustand/localContentStore';
import {ResumeButton} from './ResumeButton';

export function LocalResumeButton({title}: {title: LocalTitle}) {
  const navigate = useNavigate();
  const progressRevision = useLocalContentStore(state => state.progressRevision);
  const target = progressRevision >= 0 ? getLocalResume(title, readLocalProgress) : null;
  if (!target) return null;
  return <ResumeButton target={target} onPress={() => {
    const params = getLocalPlayerParams(title, target.episode.uri);
    if (params) navigate('/player', {state: {...params, doNotTrack: true}});
  }} />;
}
