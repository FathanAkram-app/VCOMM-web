import { z } from 'zod';
import { nrpSchema, LAPSIT_PRIORITY, LAPSIT_STATUS, CLASSIFICATION_LEVELS } from '@shared/schema';

export const USER_ROLES = ['user', 'admin', 'super_admin'] as const;

const optionalText = z.string().trim().max(255).optional().default('');
const requiredText = (label: string, max = 100) =>
  z.string().trim().min(1, `${label} wajib diisi`).max(max, `${label} terlalu panjang`);

export const createUserSchema = z.object({
  nrp: nrpSchema,
  callsign: requiredText('Callsign'),
  password: z.string().min(6, 'Password minimal 6 karakter').max(100),
  fullName: optionalText,
  rank: optionalText,
  branch: optionalText,
  role: z.preprocess(
    (v) => (v === '' || v === undefined ? 'user' : String(v).trim().toLowerCase().replace(/\s+/g, '_')),
    z.enum(USER_ROLES, { errorMap: () => ({ message: 'Role harus user, admin, atau super_admin' }) }),
  ),
});
export type CreateUserInput = z.infer<typeof createUserSchema>;

export const updateUserSchema = createUserSchema.extend({
  // The numeric rule applies when the NRP is changed (AdminService): older accounts may hold letters
  nrp: requiredText('NRP'),
  // Empty keeps the current password
  password: z.union([z.literal(''), createUserSchema.shape.password]).optional().default(''),
  // Missing keeps the current role
  role: z.enum(USER_ROLES).optional(),
});
export type UpdateUserInput = z.infer<typeof updateUserSchema>;

const yesNo = z.preprocess(
  (v) => (typeof v === 'string' ? ['ya', 'y', 'true', '1', 'yes'].includes(v.trim().toLowerCase()) : v),
  z.boolean().default(false),
);

export const rankSchema = z.object({
  rankCode: requiredText('Kode pangkat', 10),
  rankName: requiredText('Nama pangkat'),
  branch: requiredText('Kesatuan', 50),
  level: z.coerce.number().int().min(1, 'Level 1-20').max(20, 'Level 1-20'),
  isOfficer: yesNo,
});

export const branchSchema = z.object({
  branchCode: requiredText('Kode kesatuan', 10),
  branchName: requiredText('Nama kesatuan'),
  branchFullName: requiredText('Nama lengkap kesatuan', 200),
  description: z.string().trim().max(1000).optional().default(''),
});

const lower = (fallback: string) => (v: unknown) =>
  typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : fallback;

export const lapsitImportSchema = z.object({
  reporterNrp: nrpSchema,
  category: requiredText('Kategori'),
  title: requiredText('Judul', 200),
  content: requiredText('Isi laporan', 10_000),
  priority: z.preprocess(lower('normal'), z.enum(LAPSIT_PRIORITY, { errorMap: () => ({ message: `Prioritas: ${LAPSIT_PRIORITY.join('/')}` }) })),
  classification: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim().toUpperCase() : 'UNCLASSIFIED'),
    z.enum(CLASSIFICATION_LEVELS, { errorMap: () => ({ message: `Klasifikasi: ${CLASSIFICATION_LEVELS.join('/')}` }) }),
  ),
  status: z.preprocess(lower('pending'), z.enum(LAPSIT_STATUS, { errorMap: () => ({ message: `Status: ${LAPSIT_STATUS.join('/')}` }) })),
  location: optionalText,
});

export const idListSchema = z.object({
  ids: z.array(z.coerce.number().int().positive()).min(1, 'Pilih minimal satu data').max(1000),
});
