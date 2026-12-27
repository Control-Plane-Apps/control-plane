# iPhone instant load for 0.0.133

#290 covers LegendList reveal with a skeleton and estimates composer height. #291 publishes catch-up atomically and removes work-log row entrance effects. #292 shortens server discovery and replay. #293 overlaps mobile startup work and probes on wake without healthy resubscription. #294 only aligns desktop dots.

1. PR 4. Seed the first visible list and open thread from the existing SQLite snapshots matching the active identity, environment and route. Warm only the launch thread before navigation, within a bounded local wait. Keep that content visible during revalidation until authoritative data including empty or deleted results replaces it. Test cold hit, miss, corruption, isolation, offline and refresh races.
2. PR 5. Give transient resume header messages a brief grace period. Cancel on recovery, show sustained outages and real action-required states, preserve connection behavior. Test recovery, timeout and repeat wakes.
3. 3B. Fade the feed once for content arriving after frame zero. Respect reduced motion and avoid replay on cached opens, scrolling, updates and recycled rows. Preserve skeleton coverage and bottom alignment. PR 5 and 3B may proceed independently after PR 4 if files are disjoint.

Nick checks cold starts, offline recovery, fast and slow wakes and late content on iPhone after OTA.
