import React, { useEffect } from 'react';
import { useAppStore } from '../store';
import { AuxPaneSheet } from './AuxPaneSheet';

export const ArtifactsSheet: React.FC = () => {
  const { setAuxTab } = useAppStore();
  useEffect(() => {
    setAuxTab('artifacts');
  }, [setAuxTab]);
  return <AuxPaneSheet forcedCloseAriaLabel="关闭制品面板" forcedTab="artifacts" />;
};

export default ArtifactsSheet;
