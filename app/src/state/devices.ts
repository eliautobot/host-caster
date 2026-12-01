// Your devices for React: a mirror of `devices.state` (core/devices). Logic lives in core; use the `devices` singleton
// for actions (setup, join, approve ...).
import { create } from 'zustand';
import { devices, type DevicesState } from '@/core/devices';

export const useDevices = create<DevicesState>(() => devices.state);

devices.on('change', (s) => useDevices.setState(s, true));
