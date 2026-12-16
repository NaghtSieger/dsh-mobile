import React, { useEffect } from 'react';
import { useAppStore } from '../store';
import { AuxPaneSheet } from './AuxPaneSheet';

export const GitSheet: React.FC = () => {
  const { setAuxTab } = useAppStore();
  useEffect(() => {
    setAuxTab('git');
  }, [setAuxTab]);
  return <AuxPaneSheet forcedCloseAriaLabel="关闭 Git 变更面板" forcedTab="git" />;
};

export default GitSheet;
