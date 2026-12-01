// Platform icons of Your devices (no CSS here: the player chrome imports it).
import { Globe, Monitor, Smartphone, TabletSmartphone, type LucideIcon } from 'lucide-react';
import type { AccountDevicePlatform } from '@/core/devices/types';

export const PLATFORM_ICON: Record<AccountDevicePlatform, LucideIcon> = {
  desktop: Monitor,
  android: Smartphone,
  web: Globe,
  ios: TabletSmartphone,
};
