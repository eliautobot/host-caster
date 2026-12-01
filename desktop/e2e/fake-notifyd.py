#!/usr/bin/env python3
# A stand-in desktop notification server for the e2e's private D-Bus session (run-xvfb.sh): it owns
# org.freedesktop.Notifications, answers like a real one, and appends every notification it gets to the file named by
# HC_NOTIFY_LOG (one JSON line: app, summary, body), so a test can see what the app really showed.
# Needs python3-dbus and python3-gi; run-xvfb.sh starts it only when both are there.
import json
import os

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

LOG = os.environ.get("HC_NOTIFY_LOG", "")


class Notifications(dbus.service.Object):
    def __init__(self, bus):
        super().__init__(bus, "/org/freedesktop/Notifications")
        self.last = 0

    @dbus.service.method("org.freedesktop.Notifications", in_signature="", out_signature="as")
    def GetCapabilities(self):
        return ["body", "icon-static"]

    @dbus.service.method("org.freedesktop.Notifications", in_signature="susssasa{sv}i", out_signature="u")
    def Notify(self, app, replaces, icon, summary, body, actions, hints, timeout):
        self.last += 1
        if LOG:
            with open(LOG, "a", encoding="utf-8") as f:
                f.write(json.dumps({"app": str(app), "summary": str(summary), "body": str(body)}) + "\n")
        return dbus.UInt32(self.last)

    @dbus.service.method("org.freedesktop.Notifications", in_signature="u", out_signature="")
    def CloseNotification(self, nid):
        self.NotificationClosed(nid, 3)

    @dbus.service.method("org.freedesktop.Notifications", in_signature="", out_signature="ssss")
    def GetServerInformation(self):
        return ["hc-fake-notifyd", "Host-Caster tests", "1", "1.2"]

    @dbus.service.signal("org.freedesktop.Notifications", signature="uu")
    def NotificationClosed(self, nid, reason):
        pass


DBusGMainLoop(set_as_default=True)
session = dbus.SessionBus()
name = dbus.service.BusName("org.freedesktop.Notifications", session)
server = Notifications(session)
GLib.MainLoop().run()
