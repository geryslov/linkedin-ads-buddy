export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "13.0.5"
  }
  public: {
    Tables: {
      account_budgets: {
        Row: {
          account_id: string
          additional_budget_amount: number
          additional_spend: number
          budget_amount: number
          created_at: string | null
          currency: string | null
          google_budget_amount: number
          google_spend: number
          id: string
          month: string
          updated_at: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          additional_budget_amount?: number
          additional_spend?: number
          budget_amount: number
          created_at?: string | null
          currency?: string | null
          google_budget_amount?: number
          google_spend?: number
          id?: string
          month: string
          updated_at?: string | null
          user_id: string
        }
        Update: {
          account_id?: string
          additional_budget_amount?: number
          additional_spend?: number
          budget_amount?: number
          created_at?: string | null
          currency?: string | null
          google_budget_amount?: number
          google_spend?: number
          id?: string
          month?: string
          updated_at?: string | null
          user_id?: string
        }
        Relationships: []
      }
      account_google_links: {
        Row: {
          account_id: string
          created_at: string
          currency_code: string | null
          google_customer_id: string
          google_customer_name: string | null
          id: string
          login_customer_id: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          created_at?: string
          currency_code?: string | null
          google_customer_id: string
          google_customer_name?: string | null
          id?: string
          login_customer_id?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string
          created_at?: string
          currency_code?: string | null
          google_customer_id?: string
          google_customer_name?: string | null
          id?: string
          login_customer_id?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      activities: {
        Row: {
          account_id: string
          campaign_ids: NonNullable<Json>
          created_at: string
          id: string
          name: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          campaign_ids?: NonNullable<Json>
          created_at?: string
          id?: string
          name: string
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string
          campaign_ids?: NonNullable<Json>
          created_at?: string
          id?: string
          name?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      audience_campaign_assignments: {
        Row: {
          account_id: string
          audience_id: string
          campaign_id: string
          campaign_name: string | null
          created_at: string
          id: string
          last_sync_message: string | null
          last_sync_status: string | null
          last_synced_at: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          audience_id: string
          campaign_id: string
          campaign_name?: string | null
          created_at?: string
          id?: string
          last_sync_message?: string | null
          last_sync_status?: string | null
          last_synced_at?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string
          audience_id?: string
          campaign_id?: string
          campaign_name?: string | null
          created_at?: string
          id?: string
          last_sync_message?: string | null
          last_sync_status?: string | null
          last_synced_at?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "audience_campaign_assignments_audience_id_fkey"
            columns: ["audience_id"]
            isOneToOne: false
            referencedRelation: "saved_targeting_audiences"
            referencedColumns: ["id"]
          },
        ]
      }
      competitor_ad: {
        Row: {
          ad_id: number | null
          ad_url: string
          first_impression_at: string | null
          first_seen_at: string
          format: string | null
          impressions_from: number | null
          impressions_to: number | null
          is_new: boolean
          last_impression_at: string | null
          last_seen_at: string
          locations: string[] | null
          seen_at: string | null
          watch_id: number
        }
        ComputedFields: never
        Insert: {
          ad_id?: number | null
          ad_url: string
          first_impression_at?: string | null
          first_seen_at?: string
          format?: string | null
          impressions_from?: number | null
          impressions_to?: number | null
          is_new?: boolean
          last_impression_at?: string | null
          last_seen_at?: string
          locations?: string[] | null
          seen_at?: string | null
          watch_id: number
        }
        Update: {
          ad_id?: number | null
          ad_url?: string
          first_impression_at?: string | null
          first_seen_at?: string
          format?: string | null
          impressions_from?: number | null
          impressions_to?: number | null
          is_new?: boolean
          last_impression_at?: string | null
          last_seen_at?: string
          locations?: string[] | null
          seen_at?: string | null
          watch_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "competitor_ad_watch_id_fkey"
            columns: ["watch_id"]
            isOneToOne: false
            referencedRelation: "competitor_watch"
            referencedColumns: ["id"]
          },
        ]
      }
      competitor_watch: {
        Row: {
          account_id: string
          added_by: string | null
          advertiser_name: string
          advertiser_url: string | null
          checking_since: string | null
          created_at: string
          high_water_id: number | null
          id: number
          last_checked_at: string | null
          last_error: string | null
        }
        ComputedFields: never
        Insert: {
          account_id: string
          added_by?: string | null
          advertiser_name: string
          advertiser_url?: string | null
          checking_since?: string | null
          created_at?: string
          high_water_id?: number | null
          id?: number
          last_checked_at?: string | null
          last_error?: string | null
        }
        Update: {
          account_id?: string
          added_by?: string | null
          advertiser_name?: string
          advertiser_url?: string | null
          checking_since?: string | null
          created_at?: string
          high_water_id?: number | null
          id?: number
          last_checked_at?: string | null
          last_error?: string | null
        }
        Relationships: []
      }
      custom_fields: {
        Row: {
          account_id: string
          created_at: string
          entity_id: string
          entity_type: string
          field_name: string
          field_value: string | null
          id: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          created_at?: string
          entity_id: string
          entity_type: string
          field_name: string
          field_value?: string | null
          id?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string
          created_at?: string
          entity_id?: string
          entity_type?: string
          field_name?: string
          field_value?: string | null
          id?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      linkedin_ad_accounts: {
        Row: {
          account_id: string
          account_urn: string
          can_write: boolean | null
          created_at: string | null
          currency: string | null
          id: string
          last_synced_at: string | null
          name: string | null
          status: string | null
          type: string | null
          user_id: string
          user_role: string | null
        }
        ComputedFields: never
        Insert: {
          account_id: string
          account_urn: string
          can_write?: boolean | null
          created_at?: string | null
          currency?: string | null
          id?: string
          last_synced_at?: string | null
          name?: string | null
          status?: string | null
          type?: string | null
          user_id: string
          user_role?: string | null
        }
        Update: {
          account_id?: string
          account_urn?: string
          can_write?: boolean | null
          created_at?: string | null
          currency?: string | null
          id?: string
          last_synced_at?: string | null
          name?: string | null
          status?: string | null
          type?: string | null
          user_id?: string
          user_role?: string | null
        }
        Relationships: []
      }
      linkedin_company_cache: {
        Row: {
          created_at: string | null
          id: string
          last_seen_at: string | null
          logo_url: string | null
          name: string
          org_id: string
          source: string
          vanity_name: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string | null
          id?: string
          last_seen_at?: string | null
          logo_url?: string | null
          name: string
          org_id: string
          source?: string
          vanity_name?: string | null
        }
        Update: {
          created_at?: string | null
          id?: string
          last_seen_at?: string | null
          logo_url?: string | null
          name?: string
          org_id?: string
          source?: string
          vanity_name?: string | null
        }
        Relationships: []
      }
      mcp_api_keys: {
        Row: {
          api_key: string
          linkedin_token: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          api_key: string
          linkedin_token: string
          updated_at?: string
        }
        Update: {
          api_key?: string
          linkedin_token?: string
          updated_at?: string
        }
        Relationships: []
      }
      mcp_call_log: {
        Row: {
          account_id: string | null
          action: string
          created_at: string
          duration_ms: number | null
          id: number
          member_id: string | null
          ok: boolean
          params: Json | null
          status: number | null
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          action: string
          created_at?: string
          duration_ms?: number | null
          id?: number
          member_id?: string | null
          ok: boolean
          params?: Json | null
          status?: number | null
        }
        Update: {
          account_id?: string | null
          action?: string
          created_at?: string
          duration_ms?: number | null
          id?: number
          member_id?: string | null
          ok?: boolean
          params?: Json | null
          status?: number | null
        }
        Relationships: []
      }
      member_access: {
        Row: {
          ad_accounts: Json | null
          ad_accounts_synced_at: string | null
          allowed_views: string[] | null
          features: string[]
          first_name: string | null
          first_seen_at: string
          last_name: string | null
          last_seen_at: string | null
          member_id: string
          picture_url: string | null
          profile_url: string | null
          status: string
          updated_at: string
          updated_by: string | null
        }
        ComputedFields: never
        Insert: {
          ad_accounts?: Json | null
          ad_accounts_synced_at?: string | null
          allowed_views?: string[] | null
          features?: string[]
          first_name?: string | null
          first_seen_at?: string
          last_name?: string | null
          last_seen_at?: string | null
          member_id: string
          picture_url?: string | null
          profile_url?: string | null
          status?: string
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          ad_accounts?: Json | null
          ad_accounts_synced_at?: string | null
          allowed_views?: string[] | null
          features?: string[]
          first_name?: string | null
          first_seen_at?: string
          last_name?: string | null
          last_seen_at?: string | null
          member_id?: string
          picture_url?: string | null
          profile_url?: string | null
          status?: string
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: []
      }
      naming_conventions: {
        Row: {
          account_id: string
          created_at: string | null
          entity_type: string
          id: string
          segments: NonNullable<Json>
          separator: string
          updated_at: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          created_at?: string | null
          entity_type?: string
          id?: string
          segments: NonNullable<Json>
          separator?: string
          updated_at?: string | null
          user_id: string
        }
        Update: {
          account_id?: string
          created_at?: string | null
          entity_type?: string
          id?: string
          segments?: NonNullable<Json>
          separator?: string
          updated_at?: string | null
          user_id?: string
        }
        Relationships: []
      }
      profiles: {
        Row: {
          created_at: string
          email: string
          first_name: string | null
          id: string
          last_login_at: string | null
          last_name: string | null
          linkedin_profile_id: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          email: string
          first_name?: string | null
          id?: string
          last_login_at?: string | null
          last_name?: string | null
          linkedin_profile_id?: string | null
          user_id: string
        }
        Update: {
          created_at?: string
          email?: string
          first_name?: string | null
          id?: string
          last_login_at?: string | null
          last_name?: string | null
          linkedin_profile_id?: string | null
          user_id?: string
        }
        Relationships: []
      }
      published_reports: {
        Row: {
          account_id: string
          client_name: string
          id: string
          kpi_snapshot: NonNullable<Json>
          narrative_markdown: string
          published_at: string
          raw_data: Json | null
          revoked_at: string | null
          share_token: string
          user_id: string
          week_end: string
          week_start: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          client_name: string
          id?: string
          kpi_snapshot: NonNullable<Json>
          narrative_markdown: string
          published_at?: string
          raw_data?: Json | null
          revoked_at?: string | null
          share_token: string
          user_id: string
          week_end: string
          week_start: string
        }
        Update: {
          account_id?: string
          client_name?: string
          id?: string
          kpi_snapshot?: NonNullable<Json>
          narrative_markdown?: string
          published_at?: string
          raw_data?: Json | null
          revoked_at?: string | null
          share_token?: string
          user_id?: string
          week_end?: string
          week_start?: string
        }
        Relationships: []
      }
      saved_targeting_audiences: {
        Row: {
          account_id: string
          created_at: string | null
          description: string | null
          entities: NonNullable<Json>
          exclude_entities: NonNullable<Json>
          id: string
          name: string
          updated_at: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id: string
          created_at?: string | null
          description?: string | null
          entities?: NonNullable<Json>
          exclude_entities?: NonNullable<Json>
          id?: string
          name: string
          updated_at?: string | null
          user_id: string
        }
        Update: {
          account_id?: string
          created_at?: string | null
          description?: string | null
          entities?: NonNullable<Json>
          exclude_entities?: NonNullable<Json>
          id?: string
          name?: string
          updated_at?: string | null
          user_id?: string
        }
        Relationships: []
      }
      title_function_map: {
        Row: {
          confidence: number
          created_at: string | null
          id: string
          job_function_id: string
          job_function_label: string
          method: string
          normalized_title: string
          original_title: string
          overridden_by: string | null
          override_reason: string | null
          updated_at: string | null
        }
        ComputedFields: never
        Insert: {
          confidence?: number
          created_at?: string | null
          id?: string
          job_function_id: string
          job_function_label: string
          method?: string
          normalized_title: string
          original_title: string
          overridden_by?: string | null
          override_reason?: string | null
          updated_at?: string | null
        }
        Update: {
          confidence?: number
          created_at?: string | null
          id?: string
          job_function_id?: string
          job_function_label?: string
          method?: string
          normalized_title?: string
          original_title?: string
          overridden_by?: string | null
          override_reason?: string | null
          updated_at?: string | null
        }
        Relationships: []
      }
      title_metadata_cache: {
        Row: {
          created_at: string
          function_urn: string | null
          name: string
          super_title_urn: string | null
          title_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          function_urn?: string | null
          name: string
          super_title_urn?: string | null
          title_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          function_urn?: string | null
          name?: string
          super_title_urn?: string | null
          title_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      user_linked_accounts: {
        Row: {
          account_id: string
          account_name: string | null
          can_write: boolean | null
          id: string
          is_default: boolean | null
          last_accessed_at: string | null
          linked_at: string
          user_id: string
          user_role: string | null
        }
        ComputedFields: never
        Insert: {
          account_id: string
          account_name?: string | null
          can_write?: boolean | null
          id?: string
          is_default?: boolean | null
          last_accessed_at?: string | null
          linked_at?: string
          user_id: string
          user_role?: string | null
        }
        Update: {
          account_id?: string
          account_name?: string | null
          can_write?: boolean | null
          id?: string
          is_default?: boolean | null
          last_accessed_at?: string | null
          linked_at?: string
          user_id?: string
          user_role?: string | null
        }
        Relationships: []
      }
      user_roles: {
        Row: {
          created_at: string
          id: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id?: string
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      get_published_report: {
        Args: { token: string }
        Returns: {
          account_id: string
          client_name: string
          id: string
          kpi_snapshot: NonNullable<Json>
          narrative_markdown: string
          published_at: string
          raw_data: Json | null
          revoked_at: string | null
          share_token: string
          user_id: string
          week_end: string
          week_start: string
        }[]
        SetofOptions: {
          from: "*"
          to: "published_reports"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      has_role: {
        Args: {
          _role: Database["public"]["Enums"]["app_role"]
          _user_id: string
        }
        Returns: boolean
      }
      lookup_mcp_token: { Args: { p_api_key: string }; Returns: string }
    }
    Enums: {
      app_role: "admin" | "user"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      app_role: ["admin", "user"],
    },
  },
} as const
