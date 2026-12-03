import React from 'react';
import { Download, FileText, Shield, Layers, BookOpen, ArrowLeft } from 'lucide-react';
import { Link } from 'react-router-dom';

export const HandbookPage: React.FC = () => {
  const documents = [
    {
      title: 'Complete Operations Manual (HTML/PDF)',
      filename: 'FOR-DAN-COMPLETE-OPERATIONS-MANUAL.html',
      description: 'Comprehensive, beginner-friendly operations manual with cover page, table of contents, step-by-step customer & admin instructions, and visual workflows.',
      path: '/FOR-DAN-COMPLETE-OPERATIONS-MANUAL.html',
      icon: BookOpen,
      badge: 'Interactive / PDF Print',
    },
    {
      title: 'Complete Operations Manual (Markdown)',
      filename: 'FOR-DAN-COMPLETE-OPERATIONS-MANUAL.md',
      description: 'Full text operations manual in clean Markdown format for documentation repositories and offline reading.',
      path: '/FOR-DAN-COMPLETE-OPERATIONS-MANUAL.md',
      icon: FileText,
      badge: 'Markdown',
    },
    {
      title: 'Platform Feature Inventory',
      filename: 'FOR-DAN-FEATURE-INVENTORY.md',
      description: 'Exhaustive code-verified inventory of all features, routes, database tables, and implementation states across For-Dan.',
      path: '/FOR-DAN-FEATURE-INVENTORY.md',
      icon: Layers,
      badge: 'Technical Inventory',
    },
    {
      title: 'Administrator Permissions Matrix',
      filename: 'FOR-DAN-ADMIN-PERMISSIONS.md',
      description: 'Detailed permission matrix and access control policies for super, finance, operations, and compliance administrators.',
      path: '/FOR-DAN-ADMIN-PERMISSIONS.md',
      icon: Shield,
      badge: 'Security Matrix',
    },
  ];

  return (
    <div className="min-h-screen bg-[#F4F5F7] dark:bg-[#0B0C0E] text-[#111214] dark:text-[#F4F5F7] py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-5xl mx-auto space-y-8">
        
        <div className="flex items-center justify-between">
          <Link
            to="/"
            className="inline-flex items-center gap-2 text-sm font-medium text-[#686D76] hover:text-[#004AE2] transition-colors"
          >
            <ArrowLeft className="w-4 h-4" /> Back to Platform
          </Link>
          <span className="px-3 py-1 rounded-full bg-[#004AE2]/10 text-[#004AE2] text-xs font-semibold">
            For-Dan Official Documentation Center
          </span>
        </div>

        <div className="bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] rounded-3xl p-8 shadow-sm space-y-4">
          <h1 className="text-3xl font-bold tracking-tight">For-Dan Operations Handbook & Documentation</h1>
          <p className="text-base text-[#686D76] dark:text-[#7E828A] max-w-3xl">
            Access, view, and download all verified operational manuals, feature inventories, and administrator permission matrices for the For-Dan cryptocurrency exchange platform. Click any download button below to save the files instantly.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {documents.map((doc) => {
            const Icon = doc.icon;
            return (
              <div
                key={doc.filename}
                className="bg-white dark:bg-[#141518] border border-[#E2E4E9] dark:border-[#22242A] rounded-2xl p-6 shadow-sm flex flex-col justify-between space-y-6 hover:border-[#004AE2] transition-all"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="w-12 h-12 rounded-xl bg-[#004AE2]/10 text-[#004AE2] flex items-center justify-center">
                      <Icon className="w-6 h-6" />
                    </div>
                    <span className="px-2.5 py-1 rounded-full bg-[#F4F5F7] dark:bg-[#22242A] text-xs font-medium text-[#686D76]">
                      {doc.badge}
                    </span>
                  </div>
                  <h3 className="text-lg font-semibold">{doc.title}</h3>
                  <p className="text-sm text-[#686D76] dark:text-[#7E828A]">{doc.description}</p>
                  <p className="text-xs font-mono text-[#8C919D]">File: {doc.filename}</p>
                </div>

                <div className="flex items-center gap-3 pt-4 border-t border-[#E2E4E9] dark:border-[#22242A]">
                  <a
                    href={doc.path}
                    download={doc.filename}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-full bg-[#004AE2] hover:bg-[#003db5] text-white text-xs font-semibold transition-colors shadow-sm"
                  >
                    <Download className="w-4 h-4" /> Download File
                  </a>
                  <a
                    href={doc.path}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-4 py-2.5 rounded-full bg-[#E8EAEE] dark:bg-[#242528] hover:bg-[#d8dbdE] dark:hover:bg-[#32343a] text-xs font-semibold transition-colors"
                  >
                    View
                  </a>
                </div>
              </div>
            );
          })}
        </div>

      </div>
    </div>
  );
};
