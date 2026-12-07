import type { Metadata } from 'next';
import { InspectionWorkspace } from '@/components/inspection/inspection-workspace';

export const metadata: Metadata = {
  title: '大挑 · 光学划痕检测',
  description: '查看检测机台状态，复核光学元件的划痕候选并保存报告。',
};

export default function InspectionPage() {
  return <InspectionWorkspace />;
}
