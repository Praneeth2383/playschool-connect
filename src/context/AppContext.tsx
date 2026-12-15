import React, { createContext, useContext, useState, useCallback, useMemo } from "react";
import { listAttendance, listFees, schoolOpsEnabled } from "@/lib/schoolOps";
import type {
  User,
  Student,
  ClassRoom,
  Branch,
  MediaItem,
  AttendanceRecord,
  FeeEntry,
  Notification,
  ClassCurriculum,
  LessonProgress,
  LessonPlan,
  StudentReport,
  Activity,
  Subject,
} from "@/types";
import { buildReportFromData } from "@/lib/montessori";
import { parseApiResponse } from "@/lib/apiResponse";
import { API_URLS } from "@/config/api";

/** Result of a direct S3 upload via presigned URL (see `uploadGalleryImage`). */
export type GalleryUploadResult =
  | { ok: true; media: MediaItem }
  | { ok: false; message: string };

/** Profile photo upload to `gallery/avatars/{userId}/…` in the same S3 bucket as gallery (see `uploadAvatarImage`). */
export type AvatarUploadResult =
  | { ok: true; s3Key: string; s3Url: string }
  | { ok: false; message: string };

const LS_KEYS = {
  notifications: "playschool_notifications",
  lessonProgress: "playschool_lesson_progress",
  token: "playschool_token",
} as const;

/** Branch id for API scoping. Empty string = admin viewing all campuses (`sessionBranchId === null`). */
export function getEffectiveBranchScope(u: User): string {
  if (u.role === "admin") {
    if (u.sessionBranchId === null) return "";
    if (typeof u.sessionBranchId === "string" && u.sessionBranchId.length > 0) return u.sessionBranchId;
    return u.branchId ?? "";
  }
  return (u.sessionBranchId ?? u.branchId ?? "") as string;
}

interface AppState {
  currentUser: User | null;
  sessionBranchId: string | null;
  /** Resolved campus for queries; empty for admin all-campus mode */
  effectiveBranchScope: string;
  branches: Branch[];
  refreshBranches: () => Promise<void>;
  isAuthenticated: boolean;
  isBootstrapping: boolean;
  login: (email: string, password: string, branchId?: string) => Promise<boolean>;
  logout: () => void;
  /** Save profile / password to the users API and refresh the signed-in user in memory + localStorage. */
  updateProfile: (payload: {
    currentPassword: string;
    name: string;
    email: string;
    newPassword?: string;
    /** Set after a successful `uploadAvatarImage` when saving profile */
    avatarS3Key?: string;
    /** Remove stored profile photo */
    removeAvatar?: boolean;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  students: Student[];
  setStudents: React.Dispatch<React.SetStateAction<Student[]>>;
  classes: ClassRoom[];
  setClasses: React.Dispatch<React.SetStateAction<ClassRoom[]>>;
  gallery: MediaItem[];
  setGallery: React.Dispatch<React.SetStateAction<MediaItem[]>>;
  attendance: AttendanceRecord[];
  setAttendance: React.Dispatch<React.SetStateAction<AttendanceRecord[]>>;
  fees: FeeEntry[];
  setFees: React.Dispatch<React.SetStateAction<FeeEntry[]>>;
  notifications: Notification[];
  setNotifications: React.Dispatch<React.SetStateAction<Notification[]>>;
  curriculum: ClassCurriculum[];
  setCurriculum: React.Dispatch<React.SetStateAction<ClassCurriculum[]>>;
  lessonProgress: LessonProgress[];
  setLessonProgress: React.Dispatch<React.SetStateAction<LessonProgress[]>>;
  lessonPlans: LessonPlan[];
  setLessonPlans: React.Dispatch<React.SetStateAction<LessonPlan[]>>;
  studentReports: StudentReport[];
  setStudentReports: React.Dispatch<React.SetStateAction<StudentReport[]>>;
  getChildrenForParent: (parentId: string) => Student[];
  getStudentsForTeacher: (teacherId: string) => Student[];
  getActivitiesWithSubjects: (classId: string) => { activity: Activity; subjectName: string }[];
  updateLessonStage: (studentId: string, activityId: string, stage: LessonProgress["stage"]) => void;
  addSubject: (classId: string, name: string) => Promise<boolean>;
  addActivity: (classId: string, subjectId: string, name: string, description?: string) => Promise<boolean>;
  removeSubject: (classId: string, subjectId: string) => Promise<boolean>;
  removeActivity: (classId: string, subjectId: string, activityId: string) => Promise<boolean>;
  addLessonPlan: (plan: Omit<LessonPlan, "id">) => void;
  removeLessonPlan: (id: string) => void;
  generateStudentReport: (studentId: string) => void;
  uploadGalleryImage: (file: File, title: string, event: string, studentIds: string[]) => Promise<GalleryUploadResult>;
  /** Upload a profile image to S3; call `updateProfile` with `avatarS3Key` to attach it to the account. */
  uploadAvatarImage: (file: File) => Promise<AvatarUploadResult>;
  addSectionToClass: (classId: string, section: string) => void;
}

const AppContext = createContext<AppState | null>(null);

export const useApp = () => {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used within AppProvider");
  return ctx;
};

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const notificationsSyncReadyRef = React.useRef(false);
  const notificationsHydratedRef = React.useRef(false);
  const [branches, setBranches] = React.useState<Branch[]>([]);
  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    try {
      const stored = localStorage.getItem("playschool_user");
      if (!stored) return null;
      const u = JSON.parse(stored) as User;
      if (u.sessionBranchId === undefined && u.branchId) {
        return { ...u, sessionBranchId: u.branchId };
      }
      return u;
    } catch {
      return null;
    }
  });
  const [studentsState, setStudents] = useState<Student[]>([]);
  const [classesState, setClasses] = useState<ClassRoom[]>([]);
  const [galleryState, setGallery] = useState<MediaItem[]>([]);
  const [attendanceState, setAttendance] = useState<AttendanceRecord[]>([]);
  const [feesState, setFees] = useState<FeeEntry[]>([]);
  const [notificationsState, setNotifications] = useState<Notification[]>(() => {
    try {
      const stored = localStorage.getItem(LS_KEYS.notifications);
      return stored ? (JSON.parse(stored) as Notification[]) : [];
    } catch {
      return [];
    }
  });
  const [curriculumState, setCurriculum] = useState<ClassCurriculum[]>([]);
  const [lessonProgressState, setLessonProgress] = useState<LessonProgress[]>(() => {
    try {
      const stored = localStorage.getItem(LS_KEYS.lessonProgress);
      return stored ? (JSON.parse(stored) as LessonProgress[]) : [];
    } catch {
      return [];
    }
  });
  const [lessonPlansState, setLessonPlans] = useState<LessonPlan[]>([]);
  const [studentReportsState, setStudentReports] = useState<StudentReport[]>([]);
  const [isBootstrapping, setIsBootstrapping] = useState(false);

  const sessionBranchId = currentUser?.sessionBranchId ?? null;

  const effectiveBranchScope = useMemo(
    () => (currentUser ? getEffectiveBranchScope(currentUser) : ""),
    [currentUser],
  );

  const login = useCallback(async (email: string, password: string, branchId?: string): Promise<boolean> => {
    try {
      const response = await fetch(API_URLS.auth, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, branchId: branchId?.trim() || undefined }),
      });
      const raw = await response.json().catch(() => ({}));
      const data = parseApiResponse(raw);
      const user =
        (data.user as User | undefined) ??
        ((raw as Record<string, unknown>).user as User | undefined);
      const token = data.token ?? (raw as Record<string, unknown>).token;
      if (response.ok && user) {
        localStorage.setItem("playschool_user", JSON.stringify(user));
        if (typeof token === "string" && token.length > 0) {
          localStorage.setItem(LS_KEYS.token, token);
        } else {
          localStorage.removeItem(LS_KEYS.token);
        }
        setCurrentUser(user);
        return true;
      }
      return false;
    } catch (e) {
      console.error("Login Error:", e);
      return false;
    }
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(API_URLS.auth, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "list_branches" }),
        });
        if (!r.ok || cancelled) return;
        const d = parseApiResponse(await r.json());
        if (Array.isArray(d.branches)) {
          setBranches(d.branches as Branch[]);
        }
      } catch {
        /* offline */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshBranches = useCallback(async () => {
    try {
      const r = await fetch(API_URLS.auth, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "list_branches" }),
      });
      if (!r.ok) return;
      const d = parseApiResponse(await r.json());
      if (Array.isArray(d.branches)) {
        setBranches(d.branches as Branch[]);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const logout = useCallback(() => {
    localStorage.removeItem("playschool_user");
    localStorage.removeItem(LS_KEYS.token);
    setCurrentUser(null);
  }, []);

  const updateProfile = useCallback(
    async (payload: {
      currentPassword: string;
      name: string;
      email: string;
      newPassword?: string;
      avatarS3Key?: string;
      removeAvatar?: boolean;
    }): Promise<{ ok: true } | { ok: false; error: string }> => {
      if (!currentUser) {
        return { ok: false, error: "You are not signed in." };
      }
      try {
        const res = await fetch(API_URLS.users, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_profile",
            userId: currentUser.id,
            currentPassword: payload.currentPassword,
            name: payload.name,
            email: payload.email,
            ...(payload.newPassword?.trim() ? { newPassword: payload.newPassword.trim() } : {}),
            ...(payload.removeAvatar ? { removeAvatar: true } : {}),
            ...(payload.avatarS3Key ? { avatarS3Key: payload.avatarS3Key } : {}),
          }),
        });
        const raw = await res.json().catch(() => ({}));
        const data = parseApiResponse(raw);
        if (!res.ok) {
          const err =
            typeof data.error === "string"
              ? data.error
              : `Could not save (${res.status})`;
          return { ok: false, error: err };
        }
        const u = data.user as User | undefined;
        if (!u) {
          return { ok: false, error: "Server did not return an updated profile." };
        }
        setCurrentUser((prev) => {
          const merged: User = {
            ...(prev ?? u),
            ...u,
            sessionBranchId: "sessionBranchId" in u ? u.sessionBranchId : prev?.sessionBranchId,
          };
          if (!("avatarS3Key" in u)) delete merged.avatarS3Key;
          if (!("avatar" in u)) delete merged.avatar;
          const { password: _pw, ...safe } = merged as User & { password?: string };
          localStorage.setItem("playschool_user", JSON.stringify(safe));
          return merged;
        });
        return { ok: true };
      } catch (e) {
        console.error("updateProfile:", e);
        return { ok: false, error: "Network error. Try again." };
      }
    },
    [currentUser],
  );

  React.useEffect(() => {
    localStorage.setItem(LS_KEYS.notifications, JSON.stringify(notificationsState));
  }, [notificationsState]);

  React.useEffect(() => {
    localStorage.setItem(LS_KEYS.lessonProgress, JSON.stringify(lessonProgressState));
  }, [lessonProgressState]);

  React.useEffect(() => {
    if (!currentUser || !API_URLS.notifications) return;
    if (!notificationsSyncReadyRef.current || !notificationsHydratedRef.current) return;

    const timer = window.setTimeout(() => {
      fetch(API_URLS.notifications, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "upsert_notifications", notifications: notificationsState }),
      }).catch((e) => console.error("Failed to sync notifications:", e));
    }, 250);

    return () => window.clearTimeout(timer);
  }, [notificationsState, currentUser]);

  // Fees and attendance from backend/school_ops.py, refreshed so WhatsApp updates
  // (a parent's leave, a fee paid through OneThread) appear without a reload.
  React.useEffect(() => {
    if (!currentUser || !schoolOpsEnabled()) return;
    let stop = false;
    const load = () =>
      Promise.all([listFees(), listAttendance()])
        .then(([f, a]) => {
          if (stop) return;
          setFees(f);
          setAttendance(a);
        })
        .catch((e) => console.error("Failed to load fees and attendance:", e));
    load();
    const timer = window.setInterval(load, 30000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [currentUser]);

  // Fetch all data from APIs when user is logged in
  React.useEffect(() => {
    if (!currentUser) return;
    notificationsSyncReadyRef.current = false;
    notificationsHydratedRef.current = false;
    setIsBootstrapping(true);
    const loadContextData = async () => {
      try {
        const bid = getEffectiveBranchScope(currentUser);
        if (!bid && currentUser.role !== "admin") {
          logout();
          return;
        }
        const bq = bid ? `&branchId=${encodeURIComponent(bid)}` : "";
        const curriculumClassIds = new Set<string>();
        const noteCurriculumClass = (classId: string | undefined) => {
          if (classId) curriculumClassIds.add(classId);
        };

        // Load students based on role
        if (currentUser.role === "teacher") {
          const res = await fetch(
            `${API_URLS.users}?action=get_students&teacherId=${encodeURIComponent(currentUser.id)}${bq}`,
          );
          if (res.ok) {
            const data = parseApiResponse(await res.json());
            if (data.students) {
              const list = data.students as Student[];
              setStudents(list);
              list.forEach((s) => noteCurriculumClass(s.classId));
            }
            if (data.classId) {
              noteCurriculumClass(data.classId as string);
              setClasses([
                {
                  id: data.classId as string,
                  name: "",
                  teacherId: currentUser.id,
                  sections: [],
                  studentIds: (data.students as Student[])?.map((s: Student) => s.id) || [],
                },
              ]);
            }
          }
        } else if (currentUser.role === "parent") {
          const res = await fetch(
            `${API_URLS.users}?action=get_children&parentId=${encodeURIComponent(currentUser.id)}${bq}`,
          );
          if (res.ok) {
            const data = parseApiResponse(await res.json());
            if (data.children) {
              const list = data.children as Student[];
              setStudents(list);
              list.forEach((s) => noteCurriculumClass(s.classId));
            }
          }
        } else if (currentUser.role === "admin") {
          const adminStudentsUrl = bid
            ? `${API_URLS.users}?action=get_all_students&branchId=${encodeURIComponent(bid)}`
            : `${API_URLS.users}?action=get_all_students`;
          const res = await fetch(adminStudentsUrl);
          if (res.ok) {
            const data = parseApiResponse(await res.json());
            if (data.students) {
              const list = data.students as Student[];
              setStudents(list);
              list.forEach((s) => noteCurriculumClass(s.classId));
            }
          }
        }

        // Load gallery from API
        try {
          const galleryRes = await fetch(`${API_URLS.gallery}?action=list_media`);
          if (galleryRes.ok) {
            const gData = parseApiResponse(await galleryRes.json());
            if (gData.media) setGallery(gData.media as MediaItem[]);
          }
        } catch (e) { console.error('Failed to load gallery:', e); }

        // Load classes from API
        try {
          const classesRes = await fetch(API_URLS.users, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "get_classes",
              ...(bid ? { branchId: bid } : {}),
            }),
          });
          if (classesRes.ok) {
            const cData = parseApiResponse(await classesRes.json());
            if (cData.classes) {
              const list = cData.classes as ClassRoom[];
              setClasses(list);
              list.forEach((c) => noteCurriculumClass(c.id));
            }
          }
        } catch (e) { console.error('Failed to load classes:', e); }

        // Load notifications from API (if configured) to make messages/broadcast backend-backed.
        if (API_URLS.notifications) {
          try {
            const nRes = await fetch(API_URLS.notifications, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "list_notifications" }),
            });
            if (nRes.ok) {
              const nData = parseApiResponse(await nRes.json());
              if (Array.isArray(nData.notifications)) {
                setNotifications(nData.notifications as Notification[]);
              }
            }
          } catch (e) {
            console.error("Failed to load notifications:", e);
          }
        }
        notificationsHydratedRef.current = true;
        notificationsSyncReadyRef.current = true;

        if (currentUser.classId) noteCurriculumClass(currentUser.classId);

        // Load curriculum per class from API (DynamoDB)
        if (API_URLS.curriculum && curriculumClassIds.size > 0) {
          try {
            const merged: ClassCurriculum[] = [];
            for (const classId of curriculumClassIds) {
              // Use POST: API Gateway often has POST wired; GET on this URL can return 404.
              const cr = await fetch(API_URLS.curriculum, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "get_curriculum", classId }),
              });
              if (!cr.ok) continue;
              const curData = parseApiResponse(await cr.json()) as { curriculum?: ClassCurriculum };
              if (curData.curriculum) merged.push(curData.curriculum);
            }
            if (merged.length > 0) {
              setCurriculum((prev) => {
                const byId = new Map(prev.map((c) => [c.classId, c]));
                for (const c of merged) byId.set(c.classId, c);
                return Array.from(byId.values());
              });
            }
          } catch (e) {
            console.error("Failed to load curriculum:", e);
          }
        }

        // Load lesson plans + progress (same Dynamo table; API may return split or mixed `plans`)
        if (API_URLS.lessons) {
          try {
            const lessonsRes = await fetch(API_URLS.lessons, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "get_plans" }),
            });
            if (lessonsRes.ok) {
              const lData = parseApiResponse(await lessonsRes.json());
              const planRows: LessonPlan[] = [];
              const progRows: LessonProgress[] = [];
              if (Array.isArray(lData.progress)) {
                progRows.push(...(lData.progress as LessonProgress[]));
              }
              if (Array.isArray(lData.plans)) {
                for (const item of lData.plans as unknown[]) {
                  if (!item || typeof item !== "object") continue;
                  const o = item as Record<string, unknown>;
                  if (typeof o.date === "string") planRows.push(item as LessonPlan);
                  else if (o.stage) progRows.push(item as LessonProgress);
                }
              }
              if (planRows.length) setLessonPlans(planRows);
              if (progRows.length) setLessonProgress(progRows);
            }
          } catch (e) {
            console.error("Failed to load lesson plans:", e);
          }
        }

      } catch (e) {
        console.error("Failed to load user data from API:", e);
      } finally {
        setIsBootstrapping(false);
      }
    };
    loadContextData();
  }, [currentUser, logout]);

  const getChildrenForParent = useCallback(
    (parentId: string) => {
      if (!currentUser || currentUser.id !== parentId) return [];
      const childIds = currentUser.childIds;
      if (!childIds) return [];
      return studentsState.filter((s) => childIds.includes(s.id));
    },
    [studentsState, currentUser],
  );

  const getStudentsForTeacher = useCallback(
    (teacherId: string) => {
      const cls = classesState.find((c) => c.teacherId === teacherId);
      // Fallback for legacy/misaligned class records with empty teacherId:
      // teacher endpoint already returns teacher-scoped students in studentsState.
      if (!cls) return studentsState;
      return studentsState.filter((s) => cls.studentIds.includes(s.id));
    },
    [studentsState, classesState],
  );

  const getActivitiesWithSubjects = useCallback(
    (classId: string) => {
      const cc = curriculumState.find((c) => c.classId === classId);
      if (!cc) return [];
      const out: { activity: Activity; subjectName: string }[] = [];
      for (const sub of cc.subjects) {
        for (const act of sub.activities) {
          out.push({ activity: act, subjectName: sub.name });
        }
      }
      return out;
    },
    [curriculumState],
  );

  const updateLessonStage = useCallback(
    (studentId: string, activityId: string, stage: LessonProgress["stage"]) => {
      const student = studentsState.find((s) => s.id === studentId);
      const today = new Date().toISOString().split("T")[0];
      
      // Local update first
      setLessonProgress((prev) => {
        const idx = prev.findIndex((p) => p.studentId === studentId && p.activityId === activityId);
        const row: LessonProgress = {
          id: idx >= 0 ? prev[idx].id : `prog-${studentId}-${activityId}-${Date.now()}`,
          studentId,
          activityId,
          stage,
          updatedAt: today,
        };
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = row;
          return next;
        }
        return [...prev, row];
      });

      // Persistent update
      if (API_URLS.lessons) {
        fetch(API_URLS.lessons, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'update_stage', studentId, activityId, stage })
        })
          .then(async (res) => {
            if (res.ok) return;
            const body = await res.text().catch(() => "");
            console.error("Failed to sync stage update:", res.status, body);
          })
          .catch((e) => console.error('Failed to sync stage update:', e));
      } else {
        console.warn("Lessons API URL is not configured; progress is only stored locally.");
      }

      if (currentUser?.role === "teacher" && student) {
        setNotifications((prev) => [
          {
            id: `n-${Date.now()}`,
            type: "progress",
            title: "Lesson progress updated",
            message: `${student.name}: an activity was marked ${stage}.`,
            date: today,
            read: false,
            targetRoles: ["parent"],
            scope: "class",
            classId: student.classId,
          },
          ...prev,
        ]);
      }
    },
    [studentsState, currentUser?.role],
  );

  const addSubject = useCallback(async (classId: string, name: string): Promise<boolean> => {
    if (!classId.trim()) return false;
    let subject: Subject | null = null;
    let apiOk = false;
    try {
      const res = await fetch(API_URLS.curriculum, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'add_subject', classId, name })
      });
      const raw = await res.json();
      const data = parseApiResponse(raw);
      if (res.ok && data.subject) {
        subject = data.subject as Subject;
        apiOk = true;
      }
    } catch (e) { console.error("API error", e); }

    // Fallback: create locally only if API failed (avoid duplicate ids vs server)
    if (!subject) {
      const id = `sub-${classId}-${Date.now()}`;
      subject = { id, classId, name, activities: [] };
    }

    setCurriculum((prev) => {
      const exists = prev.some((c) => c.classId === classId);
      if (exists) {
        return prev.map((c) => c.classId === classId ? { ...c, subjects: [...c.subjects, subject!] } : c);
      }
      return [...prev, { classId, subjects: [subject!] }];
    });
    return apiOk;
  }, []);

  const addActivity = useCallback(async (classId: string, subjectId: string, name: string, description?: string): Promise<boolean> => {
    if (!classId.trim() || !subjectId.trim()) return false;
    let newAct: Activity | null = null;
    let apiOk = false;
    try {
      const res = await fetch(API_URLS.curriculum, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'add_activity', classId, subjectId, name, description })
      });
      const raw = await res.json();
      const data = parseApiResponse(raw);
      if (res.ok && data.activity) {
        newAct = data.activity as Activity;
        apiOk = true;
      }
    } catch (e) { console.error("API error", e); }

    if (!newAct) {
      const actId = `act-${subjectId}-${Date.now()}`;
      newAct = { id: actId, subjectId, name, description };
    }

    setCurriculum((prev) =>
      prev.map((c) => {
        if (c.classId !== classId) return c;
        return {
          ...c,
          subjects: c.subjects.map((s) =>
            s.id === subjectId ? { ...s, activities: [...s.activities, newAct!] } : s,
          ),
        };
      }),
    );
    return apiOk;
  }, []);

  const removeSubject = useCallback(async (classId: string, subjectId: string): Promise<boolean> => {
    if (!classId.trim() || !subjectId.trim()) return false;
    let apiOk = false;
    try {
      const res = await fetch(API_URLS.curriculum, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "remove_subject", classId, subjectId }),
      });
      const data = parseApiResponse(await res.json());
      if (res.ok && data.ok === true) apiOk = true;
    } catch (e) {
      console.error("API error remove_subject", e);
    }
    if (apiOk) {
      setCurriculum((prev) =>
        prev.map((c) =>
          c.classId !== classId ? c : { ...c, subjects: c.subjects.filter((s) => s.id !== subjectId) },
        ),
      );
    }
    return apiOk;
  }, []);

  const removeActivity = useCallback(async (classId: string, subjectId: string, activityId: string): Promise<boolean> => {
    if (!classId.trim() || !subjectId.trim() || !activityId.trim()) return false;
    let apiOk = false;
    try {
      const res = await fetch(API_URLS.curriculum, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "remove_activity", classId, subjectId, activityId }),
      });
      const data = parseApiResponse(await res.json());
      if (res.ok && data.ok === true) apiOk = true;
    } catch (e) {
      console.error("API error remove_activity", e);
    }
    if (apiOk) {
      setCurriculum((prev) =>
        prev.map((c) => {
          if (c.classId !== classId) return c;
          return {
            ...c,
            subjects: c.subjects.map((s) =>
              s.id !== subjectId
                ? s
                : { ...s, activities: s.activities.filter((a) => a.id !== activityId) },
            ),
          };
        }),
      );
    }
    return apiOk;
  }, []);

  const addLessonPlan = useCallback(async (plan: Omit<LessonPlan, "id">) => {
    const id = `plan-${Date.now()}`;
    // Local Update
    setLessonPlans((prev) => [...prev, { ...plan, id }]);
    
    // Persistent Update
    if (API_URLS.lessons) {
      try {
        const res = await fetch(API_URLS.lessons, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'add_plan', ...plan })
        });
        if (res.ok) {
           const data = parseApiResponse(await res.json());
           if (data.plan) {
             setLessonPlans((prev) => prev.map(p => p.id === id ? data.plan as LessonPlan : p));
           }
        }
      } catch (e) { console.error('Failed to sync lesson plan addition:', e); }
    }
  }, []);

  const removeLessonPlan = useCallback(async (id: string) => {
    // Local Update
    setLessonPlans((prev) => prev.filter((p) => p.id !== id));
    
    // Persistent Update
    if (API_URLS.lessons) {
      try {
        await fetch(API_URLS.lessons, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'remove_plan', id })
        });
      } catch (e) { console.error('Failed to sync lesson plan removal:', e); }
    }
  }, []);

  const generateStudentReport = useCallback(
    async (studentId: string) => {
      const student = studentsState.find((s) => s.id === studentId);
      if (!student) return;
      const periodLabel = new Intl.DateTimeFormat("en", { month: "long", year: "numeric" }).format(new Date());
      const base = buildReportFromData(student, curriculumState, lessonProgressState, attendanceState, periodLabel);
      
      let finalReportId = `rep-${Date.now()}`;
      let generatedAt = new Date().toISOString().split("T")[0];

      try {
        const res = await fetch(API_URLS.reports, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ studentId })
        });
        if (res.ok) {
          const data = parseApiResponse(await res.json());
          if (data.report) {
            const rep = data.report as { id?: string; generatedAt?: string };
            if (rep.id) finalReportId = rep.id;
            if (rep.generatedAt) generatedAt = rep.generatedAt as string;
          }
        }
      } catch (e) {
        console.error("API error reports", e);
      }

      setStudentReports((prev) => [{ ...base, id: finalReportId, generatedAt }, ...prev]);
      setNotifications((prev) => [
        {
          id: `n-rep-${Date.now()}`,
          type: "report",
          title: "New report available",
          message: `A progress report for ${student.name} is ready to view.`,
          date: generatedAt,
          read: false,
          targetRoles: ["parent"],
          scope: "global",
        },
        ...prev,
      ]);
    },
    [studentsState, curriculumState, lessonProgressState, attendanceState],
  );

  const uploadAvatarImage = useCallback(
    async (file: File): Promise<AvatarUploadResult> => {
      if (!currentUser) {
        return { ok: false, message: "You need to be signed in to upload a profile photo." };
      }
      const contentType = file.type?.trim() ? file.type : "image/jpeg";
      if (!contentType.startsWith("image/")) {
        return { ok: false, message: "Please choose an image file (JPEG, PNG, WebP, or GIF)." };
      }

      try {
        const presignRes = await fetch(`${API_URLS.gallery}?action=get_presigned_url`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileName: file.name || "avatar.jpg",
            contentType,
            uploadKind: "avatar",
            userId: currentUser.id,
          }),
        });
        const presignBodyText = await presignRes.text();
        if (!presignRes.ok) {
          console.error("[avatar upload] presign failed", presignRes.status, presignBodyText);
          return {
            ok: false,
            message: "Could not prepare the upload. Please try again or check your connection.",
          };
        }
        let presignRaw: unknown;
        try {
          presignRaw = JSON.parse(presignBodyText);
        } catch {
          return { ok: false, message: "Server returned an invalid response. Please try again." };
        }
        const presignData = parseApiResponse(presignRaw);
        const uploadUrl = presignData.uploadUrl as string | undefined;
        const s3Url = presignData.s3Url as string | undefined;
        const s3Key = presignData.s3Key as string | undefined;

        if (!uploadUrl || !s3Url || !s3Key) {
          return { ok: false, message: "Upload link was not provided. Please try again." };
        }

        const uploadRes = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": contentType },
          body: file,
        });
        if (!uploadRes.ok) {
          const uploadErrText = await uploadRes.text().catch(() => "");
          console.error("[avatar upload] S3 PUT failed", uploadRes.status, uploadErrText);
          return {
            ok: false,
            message:
              uploadRes.status === 403
                ? "Upload was denied. Try again, or ask an admin to check storage permissions."
                : "Could not upload the file. Check the image format and try again.",
          };
        }

        return { ok: true, s3Key, s3Url };
      } catch (e) {
        console.error("[avatar upload]", e);
        return { ok: false, message: "Network error. Try again." };
      }
    },
    [currentUser],
  );

  const uploadGalleryImage = useCallback(
    async (file: File, title: string, event: string, studentIds: string[]): Promise<GalleryUploadResult> => {
      if (!currentUser) {
        return { ok: false, message: "You need to be signed in to upload photos." };
      }

      // Presigned PUT URLs are signed for specific headers (e.g. content-type;host). The browser
      // must send the exact same Content-Type the backend used when signing. Omitting it or
      // using a different value breaks the signature; S3 may respond in ways that surface as a
      // CORS error in the console. Do not add Authorization or other custom headers on this fetch.
      const contentType = file.type?.trim() ? file.type : "image/jpeg";

      try {
        // Step 1: Get presigned URL from Lambda (must sign the same contentType as the PUT below)
        const presignRes = await fetch(`${API_URLS.gallery}?action=get_presigned_url`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileName: file.name, contentType }),
        });
        const presignBodyText = await presignRes.text();
        if (!presignRes.ok) {
          console.error("[gallery upload] presign failed", presignRes.status, presignBodyText);
          return {
            ok: false,
            message: "Could not prepare the upload. Please try again or check your connection.",
          };
        }
        let presignRaw: unknown;
        try {
          presignRaw = JSON.parse(presignBodyText);
        } catch {
          console.error("[gallery upload] presign response not JSON", presignBodyText);
          return { ok: false, message: "Server returned an invalid response. Please try again." };
        }
        const presignData = parseApiResponse(presignRaw);
        const uploadUrl = presignData.uploadUrl as string | undefined;
        const s3Url = presignData.s3Url as string | undefined;
        const s3Key = presignData.s3Key as string | undefined;

        if (!uploadUrl || !s3Url) {
          console.error("[gallery upload] missing uploadUrl or s3Url", presignData);
          return { ok: false, message: "Upload link was not provided. Please try again." };
        }

        let presignedOrigin = "";
        let presignedPath = "";
        try {
          const u = new URL(uploadUrl);
          presignedOrigin = u.origin;
          presignedPath = u.pathname;
        } catch {
          /* ignore */
        }
        console.debug("[gallery upload] S3 PUT", {
          fileName: file.name,
          fileType: file.type,
          contentType,
          presignedHost: presignedOrigin,
          presignedPath,
          ...(import.meta.env.DEV ? { uploadUrl } : {}),
        });

        // Step 2: PUT file directly to S3 — only Content-Type; no FormData, no Authorization
        const uploadRes = await fetch(uploadUrl, {
          method: "PUT",
          headers: {
            "Content-Type": contentType,
          },
          body: file,
        });
        const uploadErrText = uploadRes.ok ? "" : await uploadRes.text().catch(() => "");
        console.debug("[gallery upload] S3 response", { status: uploadRes.status, ok: uploadRes.ok, body: uploadErrText.slice(0, 500) });

        if (!uploadRes.ok) {
          console.error("[gallery upload] S3 PUT failed", uploadRes.status, uploadErrText);
          return {
            ok: false,
            message:
              uploadRes.status === 403
                ? "Upload was denied. Try again, or ask an admin to check storage permissions."
                : "Could not upload the file. Check the image format and try again.",
          };
        }

        // Step 3: Save metadata to DynamoDB via Lambda
        const mediaId = `m${Date.now()}`;
        const today = new Date().toISOString().split("T")[0];
        const mediaItem: MediaItem = {
          id: mediaId,
          url: s3Url,
          ...(s3Key ? { s3Key } : {}),
          type: "photo",
          title,
          event,
          date: today,
          studentIds,
          uploadedBy: currentUser.id,
        };

        const saveRes = await fetch(`${API_URLS.gallery}?action=save_media`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(mediaItem),
        });
        const saveText = await saveRes.text();
        let saveOuter: Record<string, unknown>;
        try {
          saveOuter = JSON.parse(saveText) as Record<string, unknown>;
        } catch {
          console.error("[gallery upload] save_media not JSON", saveText);
          return {
            ok: false,
            message: "File uploaded but saving details failed. Please try uploading again or contact support.",
          };
        }
        const lambdaStatus =
          typeof saveOuter.statusCode === "number" ? saveOuter.statusCode : saveRes.status;
        if (!saveRes.ok || lambdaStatus < 200 || lambdaStatus >= 300) {
          console.error("[gallery upload] save_media failed", lambdaStatus, saveText);
          return {
            ok: false,
            message: "Photo uploaded to storage but could not be saved to the gallery. Please try again.",
          };
        }

        const innerSave = parseApiResponse(saveOuter);
        const returned = innerSave.media;
        const toStore: MediaItem =
          returned &&
          typeof returned === "object" &&
          returned !== null &&
          "url" in returned &&
          typeof (returned as MediaItem).url === "string"
            ? (returned as MediaItem)
            : mediaItem;

        setGallery((prev) => [toStore, ...prev]);

        setNotifications((prev) => [
          {
            id: `n-gal-${Date.now()}`,
            type: "gallery",
            title: "New photos uploaded",
            message: `New photos from "${event}" have been added to the gallery.`,
            date: today,
            read: false,
            targetRoles: ["parent"],
            scope: "global",
          },
          ...prev,
        ]);

        return { ok: true, media: toStore };
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        console.error("[gallery upload] unexpected error", err);
        const msg = err.message.includes("Failed to fetch")
          ? "Upload failed (network or browser blocked the request). Check S3 bucket CORS for your site and try again."
          : "Something went wrong while uploading. Please try again.";
        return { ok: false, message: msg };
      }
    },
    [currentUser],
  );

  const addSectionToClass = useCallback((classId: string, section: string) => {
    if (!section.trim()) return;
    setClasses((prev) =>
      prev.map((c) => {
        if (c.id !== classId) return c;
        if (c.sections.includes(section.trim())) return c; // avoid duplicates
        return { ...c, sections: [...c.sections, section.trim()] };
      }),
    );
  }, []);

  const value = useMemo(
    () => ({
      currentUser,
      sessionBranchId,
      effectiveBranchScope,
      branches,
      refreshBranches,
      isAuthenticated: !!currentUser,
      isBootstrapping,
      login,
      logout,
      updateProfile,
      students: studentsState,
      setStudents,
      classes: classesState,
      setClasses,
      gallery: galleryState,
      setGallery,
      attendance: attendanceState,
      setAttendance,
      fees: feesState,
      setFees,
      notifications: notificationsState,
      setNotifications,
      curriculum: curriculumState,
      setCurriculum,
      lessonProgress: lessonProgressState,
      setLessonProgress,
      lessonPlans: lessonPlansState,
      setLessonPlans,
      studentReports: studentReportsState,
      setStudentReports,
      getChildrenForParent,
      getStudentsForTeacher,
      getActivitiesWithSubjects,
      updateLessonStage,
      addSubject,
      addActivity,
      removeSubject,
      removeActivity,
      addLessonPlan,
      removeLessonPlan,
      generateStudentReport,
      uploadGalleryImage,
      uploadAvatarImage,
      addSectionToClass,
    }),
    [
      currentUser,
      sessionBranchId,
      effectiveBranchScope,
      branches,
      refreshBranches,
      isBootstrapping,
      studentsState,
      classesState,
      galleryState,
      attendanceState,
      feesState,
      notificationsState,
      curriculumState,
      lessonProgressState,
      lessonPlansState,
      studentReportsState,
      login,
      logout,
      updateProfile,
      getChildrenForParent,
      getStudentsForTeacher,
      getActivitiesWithSubjects,
      updateLessonStage,
      addSubject,
      addActivity,
      removeSubject,
      removeActivity,
      addLessonPlan,
      removeLessonPlan,
      generateStudentReport,
      uploadGalleryImage,
      uploadAvatarImage,
      addSectionToClass,
    ],
  );

  return (
    <AppContext.Provider value={value}>
      {children}
    </AppContext.Provider>
  );
};
